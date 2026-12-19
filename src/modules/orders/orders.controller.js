import { createOrder } from "./orders.service.js";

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
