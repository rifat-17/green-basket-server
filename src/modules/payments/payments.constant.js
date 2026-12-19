export const PAYMENTS_COLLECTION = "payments";

export const PAYMENT_CURRENCY = "usd";

export const PAYMENT_SESSION_STATUS = {
  PENDING: "PENDING",
  SUCCEEDED: "SUCCEEDED",
  FAILED: "FAILED",
  EXPIRED: "EXPIRED",
};

export const STRIPE_WEBHOOK_EVENTS = {
  CHECKOUT_SESSION_COMPLETED: "checkout.session.completed",
  CHECKOUT_SESSION_ASYNC_PAYMENT_SUCCEEDED:
    "checkout.session.async_payment_succeeded",
  CHECKOUT_SESSION_ASYNC_PAYMENT_FAILED:
    "checkout.session.async_payment_failed",
};
