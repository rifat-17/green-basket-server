/**
 * Development-only seed for GreenBasket products.
 *
 * Run with: npm run seed:products
 * Never runs when NODE_ENV is "production" (or "prod").
 *
 * Images are NOT uploaded. imageUrl/imagePublicId are clearly marked
 * placeholders so seeded rows can be replaced later without Cloudinary cleanup.
 */

import { ObjectId } from "mongodb";

import {
  connectToMongoDB,
  disconnectFromMongoDB,
} from "../config/db.js";
import { getCategoriesCollection } from "../modules/categories/categories.model.js";
import { getProductsCollection } from "../modules/products/products.model.js";
import { getStoresCollection } from "../modules/stores/stores.model.js";

const STORE_ID = "6b2575760497af519b253f28";

const SEED_PRODUCTS = [
  {
    name: "Fazli Mango",
    description:
      "Sweet and juicy seasonal Fazli mangoes from Rajshahi, hand-picked and ripened naturally.",
    category: "Fruits",
    price: 180,
    discountedPrice: 160,
    unit: "1 kg",
    stockQuantity: 40,
  },
  {
    name: "Bogura Lychee",
    description:
      "Fresh Bombai lychees from Bogura with thin skin and a fragrant, juicy pulp.",
    category: "Fruits",
    price: 220,
    discountedPrice: null,
    unit: "500 gm",
    stockQuantity: 25,
  },
  {
    name: "Ripe Papaya",
    description:
      "Farm-fresh ripe papaya, rich in vitamins and perfect for breakfast or dessert.",
    category: "Fruits",
    price: 85,
    discountedPrice: 75,
    unit: "1 pc",
    stockQuantity: 30,
  },
  {
    name: "Fresh Tomato",
    description:
      "Firm, ripe tomatoes sourced from local farms, ideal for curries, salads and chutney.",
    category: "Vegetables",
    price: 70,
    discountedPrice: 60,
    unit: "1 kg",
    stockQuantity: 50,
  },
  {
    name: "Green Chilli",
    description:
      "Pungent green chillies picked this morning to add heat to everyday Bangladeshi cooking.",
    category: "Vegetables",
    price: 35,
    discountedPrice: null,
    unit: "250 gm",
    stockQuantity: 60,
  },
  {
    name: "Brinjal (Begun)",
    description:
      "Tender local brinjals with thin skin, great for beguni, bhorta and stir-fries.",
    category: "Vegetables",
    price: 60,
    discountedPrice: 55,
    unit: "1 kg",
    stockQuantity: 45,
  },
  {
    name: "Red Spinach (Lal Shak)",
    description:
      "Fresh bunches of red spinach, washed and trimmed, a staple source of iron.",
    category: "Vegetables",
    price: 20,
    discountedPrice: null,
    unit: "1 bundle",
    stockQuantity: 0,
  },
  {
    name: "Fresh Cow Milk",
    description:
      "Pure, unadulterated cow milk collected from local dairy farms every morning.",
    category: "Dairy",
    price: 90,
    discountedPrice: null,
    unit: "1 L",
    stockQuantity: 30,
  },
  {
    name: "Bogura Doi (Sweet Yogurt)",
    description:
      "Traditional thick sweet yogurt from Bogura, made with fresh milk and caramelised sugar.",
    category: "Dairy",
    price: 120,
    discountedPrice: 110,
    unit: "500 gm",
    stockQuantity: 20,
  },
  {
    name: "Farm Fresh Eggs",
    description:
      "A dozen farm-fresh eggs with firm yolks, packed carefully to avoid breakage.",
    category: "Dairy",
    price: 145,
    discountedPrice: 135,
    unit: "12 pcs",
    stockQuantity: 35,
  },
  {
    name: "Broiler Chicken",
    description:
      "Hygienically processed broiler chicken, cleaned and cut, ready for the pot.",
    category: "Meat",
    price: 195,
    discountedPrice: 185,
    unit: "1 kg",
    stockQuantity: 15,
  },
  {
    name: "Beef (Bone-in)",
    description:
      "Fresh bone-in beef from a local butcher, ideal for bhuna, rezala and curry.",
    category: "Meat",
    price: 780,
    discountedPrice: null,
    unit: "1 kg",
    stockQuantity: 10,
  },
  {
    name: "Rui Fish",
    description:
      "Fresh river rui fish sold by live weight, cleaned and cut on request.",
    category: "Fish",
    price: 380,
    discountedPrice: 360,
    unit: "1 kg",
    stockQuantity: 12,
  },
  {
    name: "Padma Hilsa Fish",
    description:
      "Premium Padma hilsa, prized for its soft texture and rich flavour, best steamed with mustard.",
    category: "Fish",
    price: 1500,
    discountedPrice: null,
    unit: "1 kg",
    stockQuantity: 5,
  },
  {
    name: "Miniket Rice",
    description:
      "Polished Miniket rice with long, slender grains, the everyday choice for Bangladeshi meals.",
    category: "Groceries",
    price: 390,
    discountedPrice: 375,
    unit: "5 kg",
    stockQuantity: 40,
  },
];

function assertNotProduction() {
  const env = String(process.env.NODE_ENV ?? "").trim().toLowerCase();

  if (env === "production" || env === "prod") {
    throw new Error("Refusing to run the product seed in production.");
  }
}

function slugify(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Placeholder assets only - nothing is uploaded to Cloudinary.
function buildPlaceholderImage(name) {
  const slug = slugify(name);

  return {
    imageUrl: `https://placehold.co/600x400?text=${encodeURIComponent(name)}`,
    imagePublicId: `seed-placeholder/${slug}`,
  };
}

async function resolveActiveCategories(names) {
  const categories = await getCategoriesCollection()
    .find({ name: { $in: names }, isActive: true })
    .toArray();

  const byName = new Map(categories.map((category) => [category.name, category]));

  const missing = names.filter((name) => !byName.has(name));
  if (missing.length > 0) {
    throw new Error(
      `Missing active categories in MongoDB: ${missing.join(", ")}`
    );
  }

  return byName;
}

async function resolveStore(storeId) {
  if (!ObjectId.isValid(storeId)) {
    throw new Error(`Invalid store id: ${storeId}`);
  }

  const store = await getStoresCollection().findOne({
    _id: new ObjectId(storeId),
    isActive: true,
  });

  if (!store) {
    throw new Error(`No active store found with id ${storeId}`);
  }

  return store;
}

async function main() {
  assertNotProduction();

  const categoryNames = [...new Set(SEED_PRODUCTS.map((p) => p.category))];

  await connectToMongoDB();

  const store = await resolveStore(STORE_ID);
  const categories = await resolveActiveCategories(categoryNames);
  const products = getProductsCollection();

  const existing = await products
    .find({ storeId: store._id }, { projection: { name: 1 } })
    .toArray();
  const existingNames = new Set(existing.map((product) => product.name));

  const now = new Date();
  let inserted = 0;
  let skipped = 0;

  for (const seed of SEED_PRODUCTS) {
    if (existingNames.has(seed.name)) {
      skipped += 1;
      continue;
    }

    const category = categories.get(seed.category);

    const product = {
      name: seed.name,
      description: seed.description,
      categoryId: category._id,
      categoryName: category.name,
      storeId: store._id,
      storeName: store.name,
      ...buildPlaceholderImage(seed.name),
      price: seed.price,
      discountedPrice: seed.discountedPrice,
      unit: seed.unit,
      stockQuantity: seed.stockQuantity,
      availability: seed.stockQuantity > 0,
      createdAt: now,
      updatedAt: now,
    };

    try {
      await products.insertOne(product);
      existingNames.add(product.name);
      inserted += 1;
    } catch (error) {
      if (error?.code === 11000) {
        skipped += 1;
        continue;
      }

      throw error;
    }
  }

  console.log(
    `Product seed finished for ${store.name} (${store._id.toString()}).`
  );
  console.log(`Inserted: ${inserted}`);
  console.log(`Skipped (already present): ${skipped}`);
}

main()
  .catch((error) => {
    console.error("Product seed failed:", error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await disconnectFromMongoDB();
    } catch (error) {
      console.error("Failed to close the MongoDB connection:", error.message);
    }
  });
