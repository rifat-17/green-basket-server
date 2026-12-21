import {
  ORDER_STATUS,
  PAYMENT_STATUS,
} from "../orders/orders.constant.js";
import { getOrdersCollection } from "../orders/orders.model.js";
import { PAYMENT_SESSION_STATUS } from "../payments/payments.constant.js";
import { getPaymentsCollection } from "../payments/payments.model.js";
import { getProductsCollection } from "../products/products.model.js";
import { resolveManagerActiveStore } from "../products/products.service.js";
import { getStoresCollection } from "../stores/stores.model.js";
import { getUsersCollection } from "../users/users.model.js";
import {
  LOW_STOCK_THRESHOLD,
  RECENT_ORDERS_LIMIT,
} from "./analytics.constant.js";

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DAILY_SALES_DAYS = 7;

function formatUtcDateKey(date) {
  return date.toISOString().slice(0, 10);
}

function buildDailySalesWindow(referenceDate = new Date()) {
  const todayUtcMs = Date.UTC(
    referenceDate.getUTCFullYear(),
    referenceDate.getUTCMonth(),
    referenceDate.getUTCDate()
  );
  const windowStart = new Date(todayUtcMs - (DAILY_SALES_DAYS - 1) * MS_PER_DAY);
  const windowEnd = new Date(todayUtcMs + MS_PER_DAY);
  const dateKeys = Array.from({ length: DAILY_SALES_DAYS }, (_, index) =>
    formatUtcDateKey(new Date(windowStart.getTime() + index * MS_PER_DAY))
  );

  return { windowStart, windowEnd, dateKeys };
}

function roundCurrency(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function getOrderItemSubtotal(item) {
  if (typeof item?.subtotal === "number" && Number.isFinite(item.subtotal)) {
    return item.subtotal;
  }

  const price = Number(item?.price);
  const quantity = Number(item?.quantity);

  if (Number.isFinite(price) && Number.isFinite(quantity)) {
    return price * quantity;
  }

  return 0;
}

async function getStoreProductStats(store) {
  const storeIdString = String(store._id);

  const [stats] = await getProductsCollection()
    .aggregate([
      {
        $match: {
          storeId: { $in: [store._id, storeIdString] },
        },
      },
      {
        $project: {
          stockQuantity: { $ifNull: ["$stockQuantity", 0] },
        },
      },
      {
        $group: {
          _id: null,
          totalProducts: { $sum: 1 },
          availableProducts: {
            $sum: {
              $cond: [{ $gt: ["$stockQuantity", 0] }, 1, 0],
            },
          },
          lowStockProducts: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $gt: ["$stockQuantity", 0] },
                    { $lte: ["$stockQuantity", LOW_STOCK_THRESHOLD] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          outOfStockProducts: {
            $sum: {
              $cond: [{ $lte: ["$stockQuantity", 0] }, 1, 0],
            },
          },
        },
      },
    ])
    .toArray();

  return {
    totalProducts: stats?.totalProducts ?? 0,
    availableProducts: stats?.availableProducts ?? 0,
    lowStockProducts: stats?.lowStockProducts ?? 0,
    outOfStockProducts: stats?.outOfStockProducts ?? 0,
  };
}

function buildOwnedItemCondition(store, storeProductIds) {
  const storeIdCandidates = [store._id, String(store._id)];

  return {
    $or: [
      { $in: ["$$item.storeId", storeIdCandidates] },
      {
        $and: [
          {
            $or: [
              { $eq: [{ $type: "$$item.storeId" }, "missing"] },
              { $eq: ["$$item.storeId", null] },
              {
                $and: [
                  { $eq: [{ $type: "$$item.storeId" }, "string"] },
                  {
                    $not: [
                      {
                        $regexMatch: {
                          input: "$$item.storeId",
                          regex: /^[0-9a-fA-F]{24}$/,
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
          { $in: ["$$item.productId", storeProductIds] },
        ],
      },
    ],
  };
}

function buildStoreStatusExpression(storeIdString) {
  return {
    $let: {
      vars: {
        storeStatus: `$storeStatuses.${storeIdString}`,
      },
      in: {
        $cond: [
          { $eq: ["$orderStatus", ORDER_STATUS.CANCELLED] },
          ORDER_STATUS.CANCELLED,
          {
            $cond: [
              { $eq: [{ $type: "$$storeStatus" }, "string"] },
              "$$storeStatus",
              { $ifNull: ["$orderStatus", null] },
            ],
          },
        ],
      },
    },
  };
}

function buildStoreSubtotalExpression() {
  return {
    $sum: {
      $map: {
        input: "$storeItems",
        as: "item",
        in: {
          $cond: [
            { $isNumber: "$$item.subtotal" },
            "$$item.subtotal",
            {
              $cond: [
                {
                  $and: [
                    { $isNumber: "$$item.price" },
                    { $isNumber: "$$item.quantity" },
                  ],
                },
                { $multiply: ["$$item.price", "$$item.quantity"] },
                0,
              ],
            },
          ],
        },
      },
    },
  };
}

function formatRecentOrder(order, store) {
  const rawItems = Array.isArray(order?.items) ? order.items : [];

  return {
    _id: order._id,
    customerName:
      typeof order.customerName === "string" ? order.customerName : null,
    createdAt: order.createdAt ?? null,
    storeSubtotal: roundCurrency(Number(order.storeSubtotal) || 0),
    paymentStatus: order.paymentStatus ?? null,
    orderStatus: order.orderStatus ?? null,
    statusVersion:
      typeof order.statusVersion === "number" ? order.statusVersion : 0,
    items: rawItems.map((item) => ({
      productId: item?.productId != null ? String(item.productId) : null,
      name: typeof item?.name === "string" ? item.name : null,
      price:
        typeof item?.price === "number" && Number.isFinite(item.price)
          ? item.price
          : null,
      quantity: item?.quantity ?? null,
      subtotal: roundCurrency(getOrderItemSubtotal(item)),
      storeName:
        typeof item?.storeName === "string" && item.storeName.trim() !== ""
          ? item.storeName
          : store.name ?? null,
    })),
  };
}

async function getStoreOrderOverview(store, referenceDate = new Date()) {
  const storeIdString = String(store._id);
  const { windowStart, windowEnd, dateKeys } =
    buildDailySalesWindow(referenceDate);
  const storeProducts = await getProductsCollection()
    .find(
      { storeId: { $in: [store._id, storeIdString] } },
      { projection: { _id: 1 } }
    )
    .toArray();
  const storeProductIds = storeProducts.flatMap((product) => [
    product._id,
    String(product._id),
  ]);

  const orderMatchConditions = [
    { "items.storeId": { $in: [store._id, storeIdString] } },
  ];

  if (storeProductIds.length > 0) {
    orderMatchConditions.push({
      "items.productId": { $in: storeProductIds },
    });
  }

  const [result] = await getOrdersCollection()
    .aggregate([
      {
        $match: {
          $or: orderMatchConditions,
        },
      },
      {
        $addFields: {
          storeItems: {
            $filter: {
              input: {
                $cond: [{ $isArray: "$items" }, "$items", []],
              },
              as: "item",
              cond: buildOwnedItemCondition(store, storeProductIds),
            },
          },
        },
      },
      {
        $match: {
          "storeItems.0": { $exists: true },
        },
      },
      {
        $addFields: {
          storeSubtotal: buildStoreSubtotalExpression(),
          storeStatus: buildStoreStatusExpression(storeIdString),
        },
      },
      {
        $facet: {
          stats: [
            {
              $group: {
                _id: null,
                totalOrders: { $sum: 1 },
                pendingOrders: {
                  $sum: {
                    $cond: [
                      { $eq: ["$storeStatus", ORDER_STATUS.PENDING] },
                      1,
                      0,
                    ],
                  },
                },
                completedOrders: {
                  $sum: {
                    $cond: [
                      { $eq: ["$storeStatus", ORDER_STATUS.DELIVERED] },
                      1,
                      0,
                    ],
                  },
                },
                totalSales: {
                  $sum: {
                    $cond: [
                      {
                        $and: [
                          {
                            $eq: ["$paymentStatus", PAYMENT_STATUS.PAID],
                          },
                          {
                            $ne: ["$storeStatus", ORDER_STATUS.CANCELLED],
                          },
                        ],
                      },
                      "$storeSubtotal",
                      0,
                    ],
                  },
                },
              },
            },
          ],
          recentOrders: [
            { $sort: { createdAt: -1, _id: -1 } },
            { $limit: RECENT_ORDERS_LIMIT },
            {
              $project: {
                _id: 1,
                customerName: "$deliveryInfo.customerName",
                createdAt: 1,
                storeSubtotal: 1,
                paymentStatus: 1,
                orderStatus: "$storeStatus",
                statusVersion: 1,
                items: "$storeItems",
              },
            },
          ],
          dailySales: [
            {
              $match: {
                createdAt: { $gte: windowStart, $lt: windowEnd },
                paymentStatus: PAYMENT_STATUS.PAID,
                storeStatus: { $ne: ORDER_STATUS.CANCELLED },
              },
            },
            {
              $group: {
                _id: {
                  $dateToString: {
                    format: "%Y-%m-%d",
                    date: "$createdAt",
                    timezone: "UTC",
                  },
                },
                sales: { $sum: "$storeSubtotal" },
                orders: { $sum: 1 },
              },
            },
            { $sort: { _id: 1 } },
          ],
          statusBreakdown: [
            {
              $group: {
                _id: "$storeStatus",
                count: { $sum: 1 },
              },
            },
          ],
        },
      },
    ])
    .toArray();

  const stats = result?.stats?.[0] ?? {};
  const recentOrders = (result?.recentOrders ?? []).map((order) =>
    formatRecentOrder(order, store)
  );
  const dailySalesMap = new Map(
    (result?.dailySales ?? []).map((entry) => [entry._id, entry])
  );
  const dailySales = dateKeys.map((date) => {
    const entry = dailySalesMap.get(date);
    return {
      date,
      sales: roundCurrency(Number(entry?.sales) || 0),
      orders: entry?.orders ?? 0,
    };
  });
  const statusCountMap = new Map(
    (result?.statusBreakdown ?? []).map((entry) => [entry._id, entry.count])
  );
  const orderStatusBreakdown = Object.values(ORDER_STATUS).map((status) => ({
    status,
    count: statusCountMap.get(status) ?? 0,
  }));

  return {
    totalOrders: stats.totalOrders ?? 0,
    pendingOrders: stats.pendingOrders ?? 0,
    completedOrders: stats.completedOrders ?? 0,
    totalSales: roundCurrency(Number(stats.totalSales) || 0),
    recentOrders,
    dailySales,
    orderStatusBreakdown,
  };
}

export async function getStoreManagerOverview({ managerId, referenceDate } = {}) {
  const store = await resolveManagerActiveStore(managerId);
  const [productStats, orderOverview] = await Promise.all([
    getStoreProductStats(store),
    getStoreOrderOverview(store, referenceDate),
  ]);

  const stats = {
    ...productStats,
    totalOrders: orderOverview.totalOrders,
    pendingOrders: orderOverview.pendingOrders,
    completedOrders: orderOverview.completedOrders,
    totalSales: orderOverview.totalSales,
  };

  return {
    store: {
      id: String(store._id),
      name: store.name ?? null,
    },
    ...stats,
    stats,
    recentOrders: orderOverview.recentOrders,
    dailySales: orderOverview.dailySales,
    orderStatusBreakdown: orderOverview.orderStatusBreakdown,
  };
}

export async function getAdminOverview() {
  const [userStatsList, totalStores, totalProducts, orderStatsList, paymentStatsList] =
    await Promise.all([
      getUsersCollection()
        .aggregate([
          {
            $group: {
              _id: null,
              totalCustomers: {
                $sum: { $cond: [{ $eq: ["$role", "CUSTOMER"] }, 1, 0] },
              },
              totalStoreManagers: {
                $sum: { $cond: [{ $eq: ["$role", "STORE_MANAGER"] }, 1, 0] },
              },
            },
          },
        ])
        .toArray(),
      getStoresCollection().countDocuments({}),
      getProductsCollection().countDocuments({}),
      getOrdersCollection()
        .aggregate([
          {
            $group: {
              _id: null,
              totalOrders: { $sum: 1 },
              pendingOrders: {
                $sum: {
                  $cond: [{ $eq: ["$orderStatus", ORDER_STATUS.PENDING] }, 1, 0],
                },
              },
              deliveredOrders: {
                $sum: {
                  $cond: [
                    { $eq: ["$orderStatus", ORDER_STATUS.DELIVERED] },
                    1,
                    0,
                  ],
                },
              },
            },
          },
        ])
        .toArray(),
      getPaymentsCollection()
        .aggregate([
          {
            $match: {
              status: PAYMENT_SESSION_STATUS.SUCCEEDED,
            },
          },
          {
            $group: {
              _id: null,
              totalRevenue: { $sum: { $ifNull: ["$amount", 0] } },
            },
          },
        ])
        .toArray(),
    ]);

  const userStats = userStatsList[0] ?? {};
  const orderStats = orderStatsList[0] ?? {};
  const paymentStats = paymentStatsList[0] ?? {};

  return {
    totalCustomers: userStats.totalCustomers ?? 0,
    totalStoreManagers: userStats.totalStoreManagers ?? 0,
    totalStores,
    totalProducts,
    totalOrders: orderStats.totalOrders ?? 0,
    pendingOrders: orderStats.pendingOrders ?? 0,
    deliveredOrders: orderStats.deliveredOrders ?? 0,
    totalRevenue: roundCurrency(Number(paymentStats.totalRevenue) || 0),
  };
}
