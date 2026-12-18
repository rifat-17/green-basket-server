import { createProduct } from "./products.service.js";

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
