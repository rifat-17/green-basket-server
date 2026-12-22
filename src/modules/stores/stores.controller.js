import {
  assignManagerToStore,
  createStore,
  listAdminStores,
  listPublicStores,
} from "./stores.service.js";

export async function listPublicStoresHandler(req, res, next) {
  try {
    const stores = await listPublicStores();

    res.status(200).json({
      success: true,
      message: "Active stores retrieved successfully",
      data: stores,
    });
  } catch (error) {
    next(error);
  }
}

export async function listAdminStoresHandler(req, res, next) {
  try {
    const stores = await listAdminStores();

    res.status(200).json({
      success: true,
      message: "Stores retrieved successfully",
      data: stores,
    });
  } catch (error) {
    next(error);
  }
}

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
      message:
        store.managerId === null
          ? "Manager unassigned from store successfully"
          : "Manager assigned to store successfully",
      data: store,
    });
  } catch (error) {
    next(error);
  }
}
