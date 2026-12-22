
import { MongoClient } from 'mongodb';
import 'dotenv/config';



export const client = new MongoClient(process.env.MONGODB_URI);


export async function connectToMongoDB() {
  try {
    await client.connect();
    console.log('You successfully connected to MongoDB!');
    return client;
  } catch (err) {
    console.error('Failed to connect to MongoDB');
    console.dir(err);
    throw err;
  }
}

export const db = client.db(process.env.MONGODB_DB_NAME || "greenBasket");

// Call this only when your application terminates
export async function disconnectFromMongoDB() {
  await client.close();
}