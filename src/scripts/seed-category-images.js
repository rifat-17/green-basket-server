/**
 * Idempotent script to populate missing category image paths in MongoDB
 * with local Modern Organic category assets under /images/categories/.
 *
 * Preserves existing non-empty category images unless --force is passed.
 * Run with: node src/scripts/seed-category-images.js
 */

import "dotenv/config";

import {
  connectToMongoDB,
  disconnectFromMongoDB,
} from "../config/db.js";
import { getCategoriesCollection } from "../modules/categories/categories.model.js";

const CATEGORY_IMAGE_MAP = new Map([
  ["fruits", "/images/categories/fruits.jpg"],
  ["vegetables", "/images/categories/vegetables.jpg"],
  ["dairy", "/images/categories/dairy.jpg"],
  ["meat", "/images/categories/meat.jpg"],
  ["fish", "/images/categories/fish.jpg"],
  ["groceries", "/images/categories/groceries.jpg"],
]);

function hasValidImage(value) {
  return typeof value === "string" && value.trim().length > 0;
}

async function run() {
  const force = process.argv.includes("--force");

  await connectToMongoDB();

  try {
    const collection = getCategoriesCollection();
    const existingCategories = await collection
      .find({})
      .sort({ name: 1 })
      .toArray();

    const bySlug = new Map(
      existingCategories.map((category) => [
        String(category.slug || "").toLowerCase(),
        category,
      ])
    );

    const updated = [];
    const skipped = [];
    const missing = [];

    for (const [slug, targetImage] of CATEGORY_IMAGE_MAP.entries()) {
      const existing = bySlug.get(slug);

      if (!existing) {
        missing.push(slug);
        continue;
      }

      if (hasValidImage(existing.image) && !force) {
        skipped.push({
          slug,
          name: existing.name,
          image: existing.image,
        });
        continue;
      }

      await collection.updateOne(
        { _id: existing._id },
        {
          $set: {
            image: targetImage,
            updatedAt: new Date(),
          },
        }
      );

      updated.push({
        slug,
        name: existing.name,
        image: targetImage,
      });
    }

    const verifiedCategories = await collection
      .find({ slug: { $in: Array.from(CATEGORY_IMAGE_MAP.keys()) } })
      .sort({ name: 1 })
      .project({ name: 1, slug: 1, image: 1, isActive: 1 })
      .toArray();

    console.log(
      JSON.stringify(
        {
          updated,
          skipped,
          missing,
          verifiedCategories,
        },
        null,
        2
      )
    );
  } finally {
    await disconnectFromMongoDB();
  }
}

run().catch((error) => {
  console.error("Failed to seed category images:", error);
  process.exitCode = 1;
});
