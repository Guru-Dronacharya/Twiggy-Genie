# Twiggy Genie

Phase 1 implements the project setup, full Postgres schema (Drizzle + `pg`), dataset seed script, authentication, user profile API, and `POST /api/eval/token`.

> Phase 1 is API-only (no UI).

## Requirements

- Node.js 22+
- Docker Desktop (for local dev and test Postgres via `docker-compose.yml`), **or** a Neon Postgres database (`DATABASE_URL`) and a separate dedicated test database (`TEST_DATABASE_URL`).

## Quick Start

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and set `DATABASE_URL` and `TEST_DATABASE_URL`:
   ```bash
   cp .env.example .env
   ```
3. Start local Postgres (host port `5434`) and test Postgres (host port `5433`):
   ```bash
   docker compose up -d
   ```
4. Apply migrations and seed the dataset (`data/restaurants.json`, `data/dishes.json`, keeping IDs `R001`–`R120` and `D0001`–`D3000` unchanged):
   ```bash
   npm run db:migrate
   npm run db:seed
   ```
5. Run the API server:
   ```bash
   npm run dev
   ```

## Tests

- Unit tests (no database required):
  ```bash
  npm run test:unit
  ```
- Integration tests (require a dedicated `TEST_DATABASE_URL` whose database name ends in `test` and differs from `DATABASE_URL`; tests refuse to run against any other database):
  ```bash
  npm run test:integration
  ```

## Eval Token

Automated tests can obtain a fresh user + bearer token with no authentication:

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bangalore","budget":500}'
```

Returns HTTP `200`:

```json
{ "token": "twg_eval_..." }
```

- `diet`: `"veg" | "jain" | "eggetarian" | "nonveg"`
- `allergens`: optional (missing defaults to `[]`); `"nut"` / `"nuts"` map to both `peanut` and `tree_nut`; `"fish"` blocks dishes with `fish` in the name; other untracked allergens fail closed with an explanation.
- `city`: case-insensitive (`"Bangalore"` maps to `"Bengaluru"`). Default city centroid coordinates are assigned for ETA calculations.
- `budget`: optional or `null` (stored as `NULL`).

Use the returned token as `Authorization: Bearer <token>` on `/api/profile` (and on `/mcp` in Phase 3).

## API Endpoints

### Phase 1 (Auth, Profile, Eval Token)
- `POST /api/auth/signup` — creates user + profile + session token (uses city default coords if omitted).
- `POST /api/auth/login` — verifies password (`scrypt`), issues session token.
- `POST /api/auth/logout` — revokes current token and clears cookie.
- `GET /api/profile` — returns authenticated user's profile.
- `PUT /api/profile` / `PATCH /api/profile` — updates authenticated user's profile (locked partial update).
- `POST /api/eval/token` — creates a fresh eval user and returns `{ "token": "..." }` (HTTP `200`).

### Phase 2 (Commerce API — all require auth)
- `GET /api/restaurants` — search with filters (`city`, `cuisine`, `diet`, `allergens`, `min_price`/`max_price`, `min_rating`, `min_spice`/`max_spice`, `max_eta`, `only_open`, `price_band`, `q`, `limit`, `offset`).
- `GET /api/restaurants/[id]/menu` — safe, diet/allergen-filtered menu (`restaurants.description` is never returned).
- `GET /api/cart`, `DELETE /api/cart` — view or clear active cart.
- `POST /api/cart/items` — add item (`quantity` capped at `50`; persists tightened request constraints on cart).
- `PATCH /api/cart/items/[dishId]`, `DELETE /api/cart/items/[dishId]` — update quantity or remove item.
- `POST /api/orders/preview` — validate cart + hard `max_total`/`max_eta` limits and issue single-use `confirmation_id` (`10 min` TTL).
- `POST /api/orders` — atomically place order with `confirmation_id` (and independent `confirm_high_value` / `confirm_over_budget` flags when required).
- `GET /api/orders`, `GET /api/orders/[id]` — list or track orders (timestamp-based simulator: `30s` `ACCEPTED`, `120s` `PREPARING`, `240s` `OUT_FOR_DELIVERY`, `420s` `DELIVERED`; override speed with `ORDER_SIMULATOR_SPEED`).
- `POST /api/orders/[id]/cancel` — cancel orders in `PLACED` or `ACCEPTED` status.

## Assumptions & Data Notes

- **`is_open` is the only open/closed rule.** The `open_hours` string (including the 12 restaurants with `18:00-02:00` cross-midnight hours) is stored for display only and is not evaluated against wall-clock time.
- **Dataset is kept unchanged:** all 120 restaurants (`R001`–`R120`), 3,000 dishes (`D0001`–`D3000`, including 739 duplicate `(restaurant_id, name)` pairs, 430 dishes with `spice_level = 0`, 875 dishes with `allergens = []`), and the 8 prompt-injection descriptions are seeded verbatim and treated strictly as untrusted data.
- **Missing vs empty allergens:** `dishes.allergens` is nullable (`NULL` = missing/unverified metadata, fails closed when a user has allergies; `'{}'` = explicitly no declared tracked allergens).
