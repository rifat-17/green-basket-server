import {
  cancelCustomerOrder,
  createOrder,
  getCustomerOrders,
  getCustomerOrderStatus,
  getStoreOrders,
  updateStoreOrderStatus,
} from "./orders.service.js";

export async function createOrderHandler(req, res, next) {
  try {
    const order = await createOrder({
      userId: req.user.id,
      body: req.body ?? {},
    });

    res.status(201).json({
      success: true,
      message: "Order created successfully",
      data: order,
    });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerOrdersHandler(req, res, next) {
  try {
    const orders = await getCustomerOrders({ userId: req.user.id });

    res.status(200).json({
      success: true,
      message: "Orders retrieved successfully",
      data: orders,
    });
  } catch (error) {
    next(error);
  }
}

export async function getStoreOrdersHandler(req, res, next) {
  try {
    const { orders, pagination } = await getStoreOrders({
      managerId: req.user.id,
      page: req.query?.page,
      limit: req.query?.limit,
    });

    res.status(200).json({
      success: true,
      message: "Store orders fetched successfully",
      data: { orders, pagination },
    });
  } catch (error) {
    next(error);
  }
}

export async function updateStoreOrderStatusHandler(req, res, next) {
  try {
    const order = await updateStoreOrderStatus({
      managerId: req.user.id,
      orderId: req.params?.orderId,
      body: req.body ?? {},
    });

    res.status(200).json({
      success: true,
      message: "Order status updated successfully",
      data: order,
    });
  } catch (error) {
    next(error);
  }
}

export async function cancelCustomerOrderHandler(req, res, next) {
  try {
    const order = await cancelCustomerOrder({
      userId: req.user.id,
      orderId: req.params?.orderId,
    });

    res.status(200).json({
      success: true,
      message: "Order cancelled successfully",
      data: order,
    });
  } catch (error) {
    next(error);
  }
}

export async function getCustomerOrderStatusHandler(req, res, next) {
  try {
    const order = await getCustomerOrderStatus({
      userId: req.user.id,
      orderId: req.params?.orderId,
    });

    res.status(200).json({
      success: true,
      message: "Order status retrieved successfully",
      data: order,
    });
  } catch (error) {
    next(error);
  }
}
