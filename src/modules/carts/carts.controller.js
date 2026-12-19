import { addItemToCart, getMyCart } from "./carts.service.js";

export async function getCartHandler(req, res, next) {
  try {
    const cart = await getMyCart({ userId: req.user.id });

    res.status(200).json({
      success: true,
      message: "Cart fetched successfully",
      data: cart,
    });
  } catch (error) {
    next(error);
  }
}

export async function addCartItemHandler(req, res, next) {
  try {
    const cart = await addItemToCart({
      userId: req.user.id,
      body: req.body ?? {},
    });

    res.status(200).json({
      success: true,
      message: "Item added to cart successfully",
      data: cart,
    });
  } catch (error) {
    next(error);
  }
}
