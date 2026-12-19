import {
  createCheckoutSession,
  handleStripeWebhook,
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

export async function stripeWebhookHandler(req, res, next) {
  try {
    const result = await handleStripeWebhook({
      rawBody: req.body,
      signature: req.headers["stripe-signature"],
    });

    res.status(200).json({
      success: true,
      message: "Webhook processed",
      data: result,
    });
  } catch (error) {
    next(error);
  }
}
