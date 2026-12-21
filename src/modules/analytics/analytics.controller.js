import {
  getAdminOverview,
  getStoreManagerOverview,
} from "./analytics.service.js";

export async function getStoreManagerOverviewHandler(req, res, next) {
  try {
    const overview = await getStoreManagerOverview({
      managerId: req.user.id,
    });

    res.status(200).json({
      success: true,
      message: "Store overview fetched successfully",
      data: overview,
    });
  } catch (error) {
    next(error);
  }
}

export async function getAdminOverviewHandler(req, res, next) {
  try {
    const overview = await getAdminOverview();

    res.status(200).json({
      success: true,
      message: "Admin overview fetched successfully",
      data: overview,
    });
  } catch (error) {
    next(error);
  }
}
