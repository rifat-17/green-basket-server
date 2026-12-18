export const getCurrentUser = (req, res) => {
  res.status(200).json({
    success: true,
    message: "Authenticated user fetched successfully",
    data: req.user,
  });
};
