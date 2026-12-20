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
