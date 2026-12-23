import "dotenv/config";
import { initializeDatabase } from "./config/db-initialization.js";
import app from "./app.js";

const PORT = process.env.PORT || 5001;


await initializeDatabase();

app.listen(PORT, () => {
  console.log(`GreenBasket server running on http://localhost:${PORT}`);
});
