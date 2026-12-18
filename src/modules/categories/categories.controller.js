import {
  createCategory,
  getActiveCategories,
} from "./categories.service.js";

export async function listCategoriesHandler(req, res, next) {
  try {
    const categories = await getActiveCategories();

    res.status(200).json({
      success: true,
      message: "Categories fetched successfully",
      data: categories,
    });
  } catch (error) {
    next(error);
  }
}

export async function createCategoryHandler(req, res, next) {
  try {
    const category = await createCategory(req.body);

    res.status(201).json({
      success: true,
      message: "Category created successfully",
      data: category,
    });
  } catch (error) {
    next(error);
  }
}
