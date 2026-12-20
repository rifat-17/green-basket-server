import {
  cancelCustomerOrder,
  createOrder,
  getCustomerOrders,
  getCustomerOrderStatus,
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
