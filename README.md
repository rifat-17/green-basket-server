# GreenBasket Server

Backend REST API for **GreenBasket**, a multi-role online grocery marketplace and delivery platform supporting **Customer**, **Store Manager**, and **Admin** workflows.

## Tech Stack

- **Runtime & Framework:** Node.js (ESM), Express 5
- **Database:** MongoDB (`mongodb` driver v7, native collections & aggregation pipelines)
- **Authentication:** Better Auth JWKS / JWT verification via `jose` with database role and active-status enforcement (inactive accounts of every role are rejected with `403`)
- **Integrations:** Stripe (`stripe`), Cloudinary (`cloudinary` + `multer`), Google Gemini (`@google/genai`)
- **Testing:** Node.js built-in test runner (`node --test --test-concurrency=1`)

## Features & API Modules

All API routes are mounted under `/api/v1`, with a health check at `GET /health`:

- **`/api/v1/auth`:** Current authenticated user lookup (`/me`)
- **`/api/v1/users`:** Customer, Store Manager, and Admin profiles, profile image upload, Admin store-manager activation/deactivation, and Admin all-users management (`GET /users/admin/users?page=&limit=`, `PATCH /users/admin/users/:id/role`, `PATCH /users/admin/users/:id/status` for role changes and block/unblock, with self-protection)
- **`/api/v1/stores`:** Public store listing, Admin store creation, and Store Manager assignment
- **`/api/v1/categories`:** Public category listing and Admin category creation
- **`/api/v1/products`:** Public catalog search/filter/sort/pagination (`sort`: `newest`, `oldest`, `price-low-to-high`, `price-high-to-low`, using effective discounted price for price sorts) and Store Manager product CRUD with Cloudinary image uploads
- **`/api/v1/carts`:** Customer cart management (get, add, update quantity, remove)
- **`/api/v1/orders`:** Customer order placement (Stripe or Cash on Delivery with atomic stock reservation/restoration), order listing, cancellation, and Store Manager fulfillment status updates
- **`/api/v1/payments`:** Stripe Checkout session creation/reuse, session verification, and Admin transaction listing/filtering
- **`/api/v1/analytics`:** Role-scoped overview statistics and MongoDB aggregation metrics for Admin, Store Manager, and Customer
- **`/api/v1/ai-assistant`:** Rate-limited, catalog-grounded Gemini grocery assistant (`POST /chat`)

## Architecture

```text
src/
├── app.js                # Express app setup, CORS, /health, DB initialization middleware, /api/v1 router, error handlers
├── server.js             # Entry point: initializes database & indexes, starts HTTP server
├── config/               # db.js, db-initialization.js, mongodb.config.js, cors.config.js, cloudinary/stripe/gemini configs
├── middlewares/          # auth.middleware.js, upload.middleware.js, rateLimit.middleware.js, error/notFound middlewares
├── modules/              # Domain modules (<name>.constant/controller/model/routes/service/validation.js)
├── routes/               # Root /api/v1 router aggregating all module routes
├── services/             # Shared external service helpers (cloudinary.service.js)
└── scripts/              # Database seeding scripts (seed-products.js)
tests/                    # Integration & unit tests (*.test.mjs)
```

## Setup & Installation

```bash
npm install
cp .env.example .env
```

Configure the environment variables in `.env` (never commit `.env`):

| Variable | Description |
| --- | --- |
| `NODE_ENV` | Runtime environment (`development` / `production`) |
| `PORT` | HTTP server port (defaults to `5001`) |
| `CLIENT_URL` | Comma-separated list of allowed CORS origins (defaults to `http://localhost:3000`) |
| `MONGODB_URI` | MongoDB connection string |
| `MONGODB_DB_NAME` | Shared MongoDB database name (defaults to `greenBasket`) |
| `BETTER_AUTH_URL` | Better Auth base URL (must match `green-basket-client`; used as JWT issuer/audience) |
| `BETTER_AUTH_SECRET` | Better Auth server-side secret |
| `GOOGLE_CLIENT_SECRET` | Google OAuth client secret |
| `CLOUDINARY_CLOUD_NAME` | Cloudinary cloud name for image uploads |
| `CLOUDINARY_API_KEY` | Cloudinary API key |
| `CLOUDINARY_API_SECRET` | Cloudinary API secret |
| `STRIPE_SECRET_KEY` | Stripe secret key |
| `STRIPE_PUBLISHABLE_KEY` | Stripe publishable key |
| `GEMINI_API_KEY` | Google Gemini API key for the AI assistant |
| `GEMINI_MODEL` | Gemini model identifier |

## Commands

```bash
# Development server (watch mode)
npm run dev

# Production start
npm start

# Seed product catalog
npm run seed:products

# Run test suite
npm test
```

## Deployment

- **Local Development:** `http://localhost:5001`
- **Vercel Project:** Linked via `.vercel/project.json` (`green-basket-server`). Set all required environment variables and `CLIENT_URL` in the Vercel project settings before deploying.
- **Repository:** `https://github.com/rifat-17/green-basket-server`
