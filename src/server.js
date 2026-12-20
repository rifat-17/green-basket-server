import "dotenv/config";
import { connectToMongoDB } from "./config/db.js";
import { ensureCartIndexes } from "./modules/carts/carts.model.js";
import { ensureCategoryIndexes } from "./modules/categories/categories.model.js";
import { ensureOrderIndexes } from "./modules/orders/orders.model.js";
import { ensurePaymentIndexes } from "./modules/payments/payments.model.js";
import { ensureStoreIndexes } from "./modules/stores/stores.model.js";
import app from "./app.js";

const PORT = process.env.PORT || 5001;


await connectToMongoDB();
await ensureStoreIndexes();
await ensureCategoryIndexes();
await ensureCartIndexes();
await ensureOrderIndexes();
await ensurePaymentIndexes();


app.listen(PORT, () => {
  console.log(`GreenBasket server running on http://localhost:${PORT}`);
});
