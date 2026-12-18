const DEFAULT_CLIENT_URL = "http://localhost:3000";

const clientUrl = process.env.CLIENT_URL || DEFAULT_CLIENT_URL;

export const corsOptions = {
  origin: clientUrl
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
};
