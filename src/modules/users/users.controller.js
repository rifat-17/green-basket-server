import { uploadProfileImage } from "../../services/cloudinary.service.js";
import { getUserProfile, updateUserProfile } from "./users.service.js";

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
