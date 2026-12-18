import "dotenv/config";
import { connectToMongoDB } from "./config/db.js";
import { ensureCategoryIndexes } from "./modules/categories/categories.model.js";
import { ensureStoreIndexes } from "./modules/stores/stores.model.js";
import app from "./app.js";

const PORT = process.env.PORT || 5001;


await connectToMongoDB();
await ensureStoreIndexes();
await ensureCategoryIndexes();


app.listen(PORT, () => {
  console.log(`GreenBasket server running on http://localhost:${PORT}`);
});
