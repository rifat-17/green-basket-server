/**
 * Development-only seed for GreenBasket products with local image uploads to Cloudinary.
 *
 * Run with: STORE_ID=<active-store-object-id> npm run seed:products
 * Never runs when NODE_ENV is "production" (or "prod").
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ObjectId } from "mongodb";

import {
  connectToMongoDB,
  disconnectFromMongoDB,
} from "../config/db.js";
import { getCategoriesCollection } from "../modules/categories/categories.model.js";
import { getProductsCollection } from "../modules/products/products.model.js";
import {
  validateDiscountedPrice,
  validatePrice,
  validateProductDescription,
  validateProductName,
  validateStockQuantity,
  validateUnit,
} from "../modules/products/products.validation.js";
import { getStoresCollection } from "../modules/stores/stores.model.js";
import {
  deleteProductImage,
  uploadProductImage,
} from "../services/cloudinary.service.js";
import { SEED_PRODUCTS_BATCH_2 } from "./seed-products-batch-2.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const SEED_ASSETS_DIR = path.resolve(
  __dirname,
  "../../seed-assets/products"
);

export const SEED_PRODUCTS = [
  {
    name: "Fazli Mango",
    description:
      "Sweet and juicy seasonal Fazli mangoes from Rajshahi, hand-picked and ripened naturally.",
    category: "Fruits",
    imageFile: "fazli-mango.jpg",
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
    imageFile: "bogura-lychee.jpg",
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
    imageFile: "ripe-papaya.jpg",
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
    imageFile: "fresh-tomato.jpg",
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
    imageFile: "green-chilli.jpg",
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
    imageFile: "brinjal-begun.jpg",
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
    imageFile: "red-spinach.jpg",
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
    imageFile: "fresh-cow-milk.jpg",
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
    imageFile: "bogura-doi.jpg",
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
    imageFile: "farm-fresh-eggs.jpg",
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
    imageFile: "broiler-chicken.jpg",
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
    imageFile: "beef-bone-in.jpg",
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
    imageFile: "rui-fish.jpg",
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
    imageFile: "padma-hilsa-fish.jpg",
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
    imageFile: "miniket-rice.jpg",
    price: 390,
    discountedPrice: 375,
    unit: "5 kg",
    stockQuantity: 40,
  },
];

export function assertNotProduction(nodeEnv = process.env.NODE_ENV) {
  const env = String(nodeEnv ?? "").trim().toLowerCase();

  if (env === "production" || env === "prod") {
    throw new Error("Refusing to run the product seed in production.");
  }
}

export function resolveSeedBatch(batchInput = process.env.SEED_BATCH) {
  const normalized = String(batchInput ?? "1").trim() || "1";

  if (normalized === "1") {
    return { batch: "1", products: SEED_PRODUCTS };
  }

  if (normalized === "2") {
    return { batch: "2", products: SEED_PRODUCTS_BATCH_2 };
  }

  throw new Error(`Invalid SEED_BATCH "${normalized}". Supported values: 1, 2.`);
}

export function normalizeProductName(name) {
  return String(name ?? "").trim().toLowerCase();
}

export function validateSeedProduct(seed) {
  const name = validateProductName(seed.name);
  const description = validateProductDescription(seed.description);
  const price = validatePrice(seed.price);
  const discountedPrice = validateDiscountedPrice(seed.discountedPrice, price);
  const unit = validateUnit(seed.unit);
  const stockQuantity = validateStockQuantity(seed.stockQuantity);

  if (typeof seed.category !== "string" || !seed.category.trim()) {
    throw new Error(`Missing category for seed product "${name}"`);
  }

  if (typeof seed.imageFile !== "string" || !seed.imageFile.trim()) {
    throw new Error(`Missing imageFile for seed product "${name}"`);
  }

  return {
    name,
    description,
    category: seed.category.trim(),
    imageFile: seed.imageFile.trim(),
    price,
    discountedPrice,
    unit,
    stockQuantity,
  };
}

export function buildSeedProductDocument({
  validatedSeed,
  category,
  store,
  uploadedImage,
  now = new Date(),
}) {
  return {
    name: validatedSeed.name,
    description: validatedSeed.description,
    categoryId: category._id,
    categoryName: category.name,
    storeId: store._id,
    storeName: store.name,
    imageUrl: uploadedImage.secure_url,
    imagePublicId: uploadedImage.public_id,
    price: validatedSeed.price,
    discountedPrice: validatedSeed.discountedPrice,
    unit: validatedSeed.unit,
    stockQuantity: validatedSeed.stockQuantity,
    availability: validatedSeed.stockQuantity > 0,
    createdAt: now,
    updatedAt: now,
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

async function resolveStoreFromEnv() {
  const storeId = process.env.STORE_ID?.trim();

  if (!storeId) {
    throw new Error("STORE_ID environment variable is required.");
  }

  if (!ObjectId.isValid(storeId)) {
    throw new Error(`Invalid STORE_ID environment variable: ${storeId}`);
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

async function cleanupUploadedImage(publicId, productName) {
  if (!publicId) {
    return;
  }

  try {
    await deleteProductImage(publicId);
  } catch (cleanupError) {
    console.error(
      `Failed to clean up Cloudinary image (${publicId}) for "${productName}":`,
      cleanupError.message
    );
  }
}

async function main() {
  assertNotProduction();

  const { batch, products: selectedManifest } = resolveSeedBatch();
  const validatedSeeds = selectedManifest.map(validateSeedProduct);
  const categoryNames = [...new Set(validatedSeeds.map((item) => item.category))];

  await connectToMongoDB();

  const store = await resolveStoreFromEnv();
  const categories = await resolveActiveCategories(categoryNames);
  const products = getProductsCollection();

  const existing = await products
    .find({ storeId: store._id }, { projection: { name: 1 } })
    .toArray();
  const existingNames = new Set(
    existing.map((product) => normalizeProductName(product.name))
  );

  let inserted = 0;
  let skipped = 0;
  const failed = [];

  for (const seed of validatedSeeds) {
    const normalizedName = normalizeProductName(seed.name);

    if (existingNames.has(normalizedName)) {
      skipped += 1;
      continue;
    }

    const category = categories.get(seed.category);
    const imagePath = path.join(SEED_ASSETS_DIR, seed.imageFile);
    let uploadedImage = null;

    try {
      const imageBuffer = await fs.readFile(imagePath);
      uploadedImage = await uploadProductImage(imageBuffer);

      const product = buildSeedProductDocument({
        validatedSeed: seed,
        category,
        store,
        uploadedImage,
        now: new Date(),
      });

      await products.insertOne(product);
      existingNames.add(normalizedName);
      inserted += 1;
    } catch (error) {
      if (uploadedImage?.public_id) {
        await cleanupUploadedImage(uploadedImage.public_id, seed.name);
      }

      if (error?.code === 11000) {
        existingNames.add(normalizedName);
        skipped += 1;
        continue;
      }

      failed.push({
        name: seed.name,
        reason: error?.message || "Unknown error",
      });
    }
  }

  console.log(
    `Product seed (batch ${batch}) finished for ${store.name} (${store._id.toString()}).`
  );
  console.log(`Inserted: ${inserted}`);
  console.log(`Skipped (already present): ${skipped}`);
  console.log(`Failed: ${failed.length}`);

  if (failed.length > 0) {
    for (const item of failed) {
      console.error(` - ${item.name}: ${item.reason}`);
    }
    process.exitCode = 1;
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === __filename;

if (isDirectExecution) {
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
}
