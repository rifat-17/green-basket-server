import "dotenv/config";
import { connectToMongoDB } from "./config/db.js";
import app from "./app.js";

const PORT = process.env.PORT || 5001;


await connectToMongoDB();


app.listen(PORT, () => {
  console.log(`GreenBasket server running on http://localhost:${PORT}`);
});
