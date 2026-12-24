import { uploadProfileImage } from "../../services/cloudinary.service.js";
import {
  getUserProfile,
  listStoreManagers,
  listUsers,
  updateStoreManagerStatus,
  updateUserProfile,
  updateUserRole,
  updateUserStatus,
} from "./users.service.js";

export async function getMyProfileHandler(req, res, next) {
  try {
    const profile = await getUserProfile(req.user.id);

    res.status(200).json({
      success: true,
      message: "Profile fetched successfully",
      data: profile,
    });
  } catch (error) {
    next(error);
  }
}

export async function updateMyProfileHandler(req, res, next) {
  try {
    const profile = await updateUserProfile(req.user.id, req.body);

    res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      data: profile,
    });
  } catch (error) {
    next(error);
  }
}

export async function uploadMyProfileImageHandler(req, res, next) {
  try {
    const uploadedImage = await uploadProfileImage(req.file?.buffer);

    res.status(201).json({
      success: true,
      message: "Profile image uploaded successfully",
      data: {
        url: uploadedImage.secure_url,
        publicId: uploadedImage.public_id,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function listStoreManagersHandler(req, res, next) {
  try {
    const managers = await listStoreManagers();

    res.status(200).json({
      success: true,
      message: "Store managers fetched successfully",
      data: managers,
    });
  } catch (error) {
    next(error);
  }
}

export async function updateStoreManagerStatusHandler(req, res, next) {
  try {
    const manager = await updateStoreManagerStatus(req.params.id, req.body);

    res.status(200).json({
      success: true,
      message: "Store manager status updated successfully",
      data: manager,
    });
  } catch (error) {
    next(error);
  }
}

export async function listUsersHandler(req, res, next) {
  try {
    const result = await listUsers({
      page: req.query?.page,
      limit: req.query?.limit,
    });

    res.status(200).json({
      success: true,
      message: "Users fetched successfully",
      data: result,
    });
  } catch (error) {
    next(error);
  }
}

export async function updateUserRoleHandler(req, res, next) {
  try {
    const user = await updateUserRole({
      adminId: req.user.id,
      userId: req.params.id,
      payload: req.body,
    });

    res.status(200).json({
      success: true,
      message: "User role updated successfully",
      data: user,
    });
  } catch (error) {
    next(error);
  }
}

export async function updateUserStatusHandler(req, res, next) {
  try {
    const user = await updateUserStatus({
      adminId: req.user.id,
      userId: req.params.id,
      payload: req.body,
    });

    res.status(200).json({
      success: true,
      message: "User status updated successfully",
      data: user,
    });
  } catch (error) {
    next(error);
  }
}
