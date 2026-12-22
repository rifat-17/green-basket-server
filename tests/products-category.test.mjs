import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { ObjectId } from "mongodb";

import { client, connectToMongoDB, db } from "../src/config/db.js";
import { getShopProducts } from "../src/modules/products/products.service.js";
import { validateProductListQuery } from "../src/modules/products/products.validation.js";

const fixture = {
  marker: "",
  categoryA: new ObjectId(),
  categoryB: new ObjectId(),
  storeA: new ObjectId(),
  storeB: new ObjectId(),
  products: {},
  insertedIds: [],
};

before(async () => {
  await connectToMongoDB();

  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  fixture.marker = `category-filter-${suffix}`;

  const baseTime = Date.UTC(2099, 0, 1, 0, 0, 0);
  const productDocs = [
    [
      "C1",
      {
        name: `${fixture.marker} Carrots`,
        description: "Crunchy root vegetable",
        categoryId: fixture.categoryA,
        categoryName: "Vegetables",
        storeId: fixture.storeA,
        storeName: `${fixture.marker} Alpha Store`,
        price: 100,
        discountedPrice: null,
        availability: true,
      },
    ],
    [
      "C2",
      {
        name: `${fixture.marker} Apples`,
        description: "Sweet orchard fruit",
        categoryId: fixture.categoryB,
        categoryName: "Fruits",
        storeId: fixture.storeA,
        storeName: `${fixture.marker} Alpha Store`,
        price: 100,
        discountedPrice: 50,
        availability: true,
      },
    ],
    [
      "C3",
      {
        name: `${fixture.marker} Milk`,
        description: "Fresh dairy",
        categoryId: fixture.categoryA,
        categoryName: "Vegetables",
        storeId: fixture.storeB,
        storeName: `${fixture.marker} Beta Store`,
        price: 200,
        discountedPrice: 150,
        availability: false,
      },
    ],
    [
      "C4",
      {
        name: `${fixture.marker} Bread`,
        description: "Baked loaf",
        categoryId: fixture.categoryB,
        categoryName: "Bakery",
        storeId: fixture.storeB,
        storeName: `${fixture.marker} Beta Store`,
        price: 80,
        discountedPrice: null,
        availability: true,
      },
    ],
    [
      "C5",
      {
        name: `${fixture.marker} Eggs`,
        description: "Free range eggs",
        categoryId: fixture.categoryA,
        categoryName: "Vegetables",
        storeId: fixture.storeA,
        storeName: `${fixture.marker} Alpha Store`,
        price: 120,
        discountedPrice: null,
        availability: false,
      },
    ],
    [
      "C6",
      {
        name: `${fixture.marker} Spinach`,
        description: "Leafy greens",
        categoryId: fixture.categoryA,
        categoryName: "Vegetables",
        storeId: fixture.storeB,
        storeName: `${fixture.marker} Beta Store`,
        price: 140,
        discountedPrice: 90,
        availability: true,
      },
    ],
    [
      "C7",
      {
        name: `${fixture.marker} Tomato`,
        description: "Vine ripened",
        categoryId: fixture.categoryB,
        // Same categoryName as category A to prove matching uses exact categoryId.
        categoryName: "Vegetables",
        storeId: fixture.storeA,
        storeName: `${fixture.marker} Alpha Store`,
        price: 100,
        discountedPrice: null,
        availability: true,
      },
    ],
  ];

  productDocs.forEach(([key, doc], index) => {
    const createdAt = new Date(baseTime + (index + 1) * 1000);
    fixture.products[key] = {
      _id: new ObjectId(),
      imageUrl: "https://placehold.co/600x400?text=category-filter-test",
      imagePublicId: `test-placeholder/${fixture.marker}-${key}`,
      unit: "1 kg",
      stockQuantity: doc.availability ? 10 : 0,
      createdAt,
      updatedAt: createdAt,
      ...doc,
    };
  });

  const docs = Object.values(fixture.products);
  const result = await db.collection("products").insertMany(docs);
  fixture.insertedIds = Object.values(result.insertedIds);
});

after(async () => {
  if (fixture.insertedIds.length > 0) {
    await db.collection("products").deleteMany({
      _id: { $in: fixture.insertedIds },
    });
  }

  await client.close();
});

function expectedIds(keys) {
  return keys.map((key) => String(fixture.products[key]._id));
}

test("validateProductListQuery accepts, trims, and converts categoryId to ObjectId", () => {
  const categoryHex = fixture.categoryA.toHexString();

  assert.equal(validateProductListQuery().categoryId, undefined);
  assert.equal(validateProductListQuery({ categoryId: "   " }).categoryId, undefined);

  const validated = validateProductListQuery({ categoryId: ` ${categoryHex} ` });

  assert.ok(validated.categoryId instanceof ObjectId);
  assert.equal(validated.categoryId.toHexString(), categoryHex);
});

test("validateProductListQuery rejects invalid categoryId values with 400", () => {
  const invalidValues = [
    "not-an-object-id",
    "123",
    "123456789012",
    new ObjectId(),
    fixture.categoryA,
    "zzzzzzzzzzzzzzzzzzzzzzzz",
  ];

  for (const categoryId of invalidValues) {
    assert.throws(
      () => validateProductListQuery({ categoryId }),
      (error) =>
        error.statusCode === 400 && /valid categoryId/i.test(error.message),
      `Expected 400 for categoryId ${String(categoryId)}`
    );
  }
});

test("getShopProducts filters by exact categoryId and ignores matching categoryName on other categories", async () => {
  const categoryA = await getShopProducts({
    search: fixture.marker,
    categoryId: fixture.categoryA.toHexString(),
  });

  assert.ok(Array.isArray(categoryA));
  assert.deepEqual(
    categoryA.map((product) => String(product._id)),
    expectedIds(["C6", "C5", "C3", "C1"])
  );

  const categoryB = await getShopProducts({
    search: fixture.marker,
    categoryId: fixture.categoryB.toHexString(),
  });

  assert.deepEqual(
    categoryB.map((product) => String(product._id)),
    expectedIds(["C7", "C4", "C2"])
  );
});

test("getShopProducts returns an empty array for an unused valid categoryId", async () => {
  const products = await getShopProducts({
    search: fixture.marker,
    categoryId: new ObjectId().toHexString(),
  });

  assert.ok(Array.isArray(products));
  assert.deepEqual(products, []);
});

test("getShopProducts rejects an invalid categoryId with 400", async () => {
  for (const categoryId of ["not-an-object-id", "123", "123456789012"]) {
    await assert.rejects(
      () => getShopProducts({ categoryId }),
      (error) => error.statusCode === 400,
      `Expected 400 for categoryId ${categoryId}`
    );
  }
});

test("getShopProducts combines categoryId with search, price, store, and availability filters", async () => {
  const categoryId = fixture.categoryA.toHexString();

  const categoryAndAvailability = await getShopProducts({
    search: fixture.marker,
    categoryId,
    availability: "true",
  });
  assert.deepEqual(
    categoryAndAvailability.map((product) => String(product._id)),
    expectedIds(["C6", "C1"])
  );

  const categoryAndPrice = await getShopProducts({
    search: fixture.marker,
    categoryId,
    minPrice: "85",
    maxPrice: "100",
  });
  assert.deepEqual(
    categoryAndPrice.map((product) => String(product._id)),
    expectedIds(["C6", "C1"])
  );

  const categoryAndStore = await getShopProducts({
    search: fixture.marker,
    categoryId,
    storeId: fixture.storeA.toHexString(),
  });
  assert.deepEqual(
    categoryAndStore.map((product) => String(product._id)),
    expectedIds(["C5", "C1"])
  );

  const allFilters = await getShopProducts({
    search: fixture.marker,
    categoryId,
    availability: "true",
    minPrice: "85",
    maxPrice: "100",
    storeId: fixture.storeA.toHexString(),
  });
  assert.ok(Array.isArray(allFilters));
  assert.deepEqual(
    allFilters.map((product) => String(product._id)),
    expectedIds(["C1"])
  );

  const unavailableInStoreB = await getShopProducts({
    search: fixture.marker,
    categoryId,
    availability: "false",
    storeId: fixture.storeB.toHexString(),
  });
  assert.deepEqual(
    unavailableInStoreB.map((product) => String(product._id)),
    expectedIds(["C3"])
  );
});

test("getShopProducts preserves pagination behavior when filtering by categoryId", async () => {
  const query = {
    search: fixture.marker,
    categoryId: fixture.categoryA.toHexString(),
  };

  const pageOne = await getShopProducts({ ...query, page: "1", limit: "2" });
  assert.ok(!Array.isArray(pageOne));
  assert.deepEqual(
    pageOne.products.map((product) => String(product._id)),
    expectedIds(["C6", "C5"])
  );
  assert.deepEqual(pageOne.pagination, {
    page: 1,
    limit: 2,
    total: 4,
    totalPages: 2,
    hasNextPage: true,
    hasPreviousPage: false,
  });

  const pageTwo = await getShopProducts({ ...query, page: "2", limit: "2" });
  assert.deepEqual(
    pageTwo.products.map((product) => String(product._id)),
    expectedIds(["C3", "C1"])
  );
  assert.deepEqual(pageTwo.pagination, {
    page: 2,
    limit: 2,
    total: 4,
    totalPages: 2,
    hasNextPage: false,
    hasPreviousPage: true,
  });

  const combinedPagination = await getShopProducts({
    ...query,
    availability: "true",
    storeId: fixture.storeB.toHexString(),
    page: "1",
    limit: "1",
  });
  assert.deepEqual(
    combinedPagination.products.map((product) => String(product._id)),
    expectedIds(["C6"])
  );
  assert.deepEqual(combinedPagination.pagination, {
    page: 1,
    limit: 1,
    total: 1,
    totalPages: 1,
    hasNextPage: false,
    hasPreviousPage: false,
  });

  const emptyPage = await getShopProducts({
    search: fixture.marker,
    categoryId: new ObjectId().toHexString(),
    page: "1",
    limit: "2",
  });
  assert.deepEqual(emptyPage.products, []);
  assert.deepEqual(emptyPage.pagination, {
    page: 1,
    limit: 2,
    total: 0,
    totalPages: 0,
    hasNextPage: false,
    hasPreviousPage: false,
  });
});
