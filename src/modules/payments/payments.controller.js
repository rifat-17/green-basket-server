import {
  createCheckoutSession,
  getAdminTransactions,
  verifyCheckoutSession,
} from "./payments.service.js";

export async function createCheckoutSessionHandler(req, res, next) {
  try {
    const result = await createCheckoutSession({
      userId: req.user.id,
      orderId: req.body?.orderId,
    });

    res.status(200).json({
      success: true,
      message: "Checkout session created successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function verifyCheckoutSessionHandler(req, res, next) {
  try {
    const result = await verifyCheckoutSession({
      userId: req.user.id,
      orderId: req.body?.orderId,
      sessionId: req.body?.sessionId,
    });

    res.status(200).json({
      success: true,
      message: "Payment verified successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function getAdminTransactionsHandler(req, res, next) {
  try {
    const result = await getAdminTransactions({
      status: req.query?.status,
      page: req.query?.page,
      limit: req.query?.limit,
    });

    res.status(200).json({
      success: true,
      message: "Transactions fetched successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

