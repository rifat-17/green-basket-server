import {
  addItemToCart,
  getMyCart,
  removeCartItem,
  updateCartItemQuantity,
} from "./carts.service.js";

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

export async function updateCartItemHandler(req, res, next) {
  try {
    const cart = await updateCartItemQuantity({
      userId: req.user.id,
      productId: req.params.productId,
      body: req.body ?? {},
    });

    res.status(200).json({
      success: true,
      message: "Cart item updated successfully",
      data: cart,
    });
  } catch (error) {
    next(error);
  }
}

export async function removeCartItemHandler(req, res, next) {
  try {
    const cart = await removeCartItem({
      userId: req.user.id,
      productId: req.params.productId,
    });

    res.status(200).json({
      success: true,
      message: "Cart item removed successfully",
      data: cart,
    });
  } catch (error) {
    next(error);
  }
}
