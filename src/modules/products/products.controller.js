import {
  createProduct,
  deleteProduct,
  getMyProducts,
  getShopProductById,
  getShopProducts,
  updateProduct,
} from "./products.service.js";
import { validateProductListQuery } from "./products.validation.js";

function hasQueryValue(value) {
  return (
    value !== undefined &&
    value !== null &&
    !(typeof value === "string" && value.trim() === "")
  );
}

export async function listProductsHandler(req, res, next) {
  try {
    const validatedQuery = validateProductListQuery(req.query ?? {});
    const shopQuery = {
      search: validatedQuery.search,
      minPrice: validatedQuery.minPrice,
      maxPrice: validatedQuery.maxPrice,
      storeId: validatedQuery.storeId?.toHexString(),
      categoryId: validatedQuery.categoryId?.toHexString(),
      availability:
        validatedQuery.availability === undefined
          ? undefined
          : String(validatedQuery.availability),
      sort: validatedQuery.sort,
    };

    // getShopProducts reads query-string values, so keep pagination presence explicit.
    if (hasQueryValue(req.query?.page)) {
      shopQuery.page = String(validatedQuery.page);
    }

    if (hasQueryValue(req.query?.limit)) {
      shopQuery.limit = String(validatedQuery.limit);
    }

    const result = await getShopProducts(shopQuery);

    if (Array.isArray(result)) {
      res.status(200).json({
        success: true,
        message: "Products fetched successfully",
        data: result,
      });
      return;
    }

    res.status(200).json({
      success: true,
      message: "Products fetched successfully",
      data: result.products,
      pagination: result.pagination,
    });
  } catch (error) {
    next(error);
  }
}

export async function getProductHandler(req, res, next) {
  try {
    const product = await getShopProductById(req.params.id);

    if (!product) {
      res.status(404).json({
        success: false,
        message: "Product not found",
      });
      return;
    }

    res.status(200).json({
      success: true,
      message: "Product fetched successfully",
      data: product,
    });
  } catch (error) {
    next(error);
  }
}

export async function listMyProductsHandler(req, res, next) {
  try {
    const { products, pagination } = await getMyProducts({
      managerId: req.user.id,
      page: req.query.page,
      limit: req.query.limit,
    });

    res.status(200).json({
      success: true,
      message: "Store products fetched successfully",
      data: { products, pagination },
    });
  } catch (error) {
    next(error);
  }
}

export async function createProductHandler(req, res, next) {
  try {
    const product = await createProduct({
      managerId: req.user.id,
      body: req.body ?? {},
      imageBuffer: req.file?.buffer,
    });

    res.status(201).json({
      success: true,
      message: "Product created successfully",
      data: product,
    });
  } catch (error) {
    next(error);
  }
}

export async function updateProductHandler(req, res, next) {
  try {
    const product = await updateProduct({
      managerId: req.user.id,
      productId: req.params.id,
      body: req.body ?? {},
      imageBuffer: req.file?.buffer,
    });

    res.status(200).json({
      success: true,
      message: "Product updated successfully",
      data: product,
    });
  } catch (error) {
    next(error);
  }
}

export async function deleteProductHandler(req, res, next) {
  try {
    const product = await deleteProduct({
      managerId: req.user.id,
      productId: req.params.id,
    });

    res.status(200).json({
      success: true,
      message: "Product deleted successfully",
      data: product,
    });
  } catch (error) {
    next(error);
  }
}
