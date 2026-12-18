import {
  assignManagerToStore,
  createStore,
} from "./stores.service.js";

export async function createStoreHandler(req, res, next) {
  try {
    const store = await createStore(req.body);

    res.status(201).json({
      success: true,
      message: "Store created successfully",
      data: store,
    });
  } catch (error) {
    next(error);
  }
}

export async function assignManagerHandler(req, res, next) {
  try {
    const store = await assignManagerToStore(req.params.id, req.body?.managerId);

    res.status(200).json({
      success: true,
      message: "Manager assigned to store successfully",
      data: store,
    });
  } catch (error) {
    next(error);
  }
}
