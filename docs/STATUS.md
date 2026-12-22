# Project Status — Phase 2

Updated: 2026-12-22

## Phase 1: Approved & Pushed
- Initial commit `66ee6a6` (`main`) and hardening commit `f454c78` (`FOR UPDATE` partial profile updates + Section 6 tests) pushed to `https://github.com/Guru-Dronacharya/Twiggy-Genie.git`.
- `.env` confirmed gitignored and never committed.

## Phase 2: Complete & Verified

### Built
- **Schema migration (`src/db/migrations/0001_cart_constraints.sql`):**
  - Added `constraint_diet`, `constraint_allergens`, `constraint_max_total_inr`, `constraint_max_eta_minutes` (with `CHECK` constraints) to `carts`.
- **Core business logic (`src/core/`):**
  - `constants.ts`: Phase 2 constants (`MAX_ITEM_QUANTITY=50`, `HIGH_VALUE_THRESHOLD_INR=2000`, `DELIVERY_FEE_INR=0`, `DELIVERY_SPEED_KMH=20`, `MIN_TRAVEL_MINUTES=5`, `CONFIRMATION_TTL_SECONDS=600`, simulator thresholds `30s/120s/240s/420s`, `ORDER_SIMULATOR_SPEED` multiplier).
  - `constraints.ts`: diet strictness lattice (`jain > veg > eggetarian > nonveg`), additive allergen union, `min` tightening for `max_total`/`max_eta`, loosening clamping with `constraints_clamped` flag.
  - `eta.ts`: Haversine distance, `20 km/h` travel time with `5 min` floor, `MAX(prep_minutes)` across cart items.
  - `catalog.ts`: `searchRestaurants` and `getMenu` using explicit column projections (never selects `restaurants.description`).
  - `cart.ts`: `viewCart`, `addToCart`, `updateCartItem`, `removeFromCart`, `clearCart` with race-safe `ensureLockedActiveCart` (`INSERT ... ON CONFLICT DO NOTHING` + `SELECT ... FOR UPDATE`), consistent lock order (`profile FOR SHARE` → `cart FOR UPDATE`) on every mutation, persisted cart constraints tightened on each call (including when `add`/`update` is rejected by a guardrail, without modifying cart items or `restaurant_id`), kept when removing the last item (only `restaurant_id` resets), and reset on `clearCart` and checkout; quantity cap `50`, single-restaurant cart rule, and live diet/allergen/closed/hard-limit checks.
  - `orders.ts`: `previewOrder` (rejects empty cart with `409 CART_EMPTY`), `placeOrder` (strict lock order `confirmations FOR UPDATE` → `profiles FOR UPDATE` → `carts FOR UPDATE`; validates stale/expired/used/price/address/diet/allergen/hard `max_total` & `max_eta`/independent `confirm_high_value` & `confirm_over_budget`; atomic single-use consume), `listOrders` (CAS status update with `WHERE status = read_status`, re-reads true state on race so concurrent cancels are never overwritten), `trackOrder`, `cancelOrder` (`PLACED`/`ACCEPTED` only), deterministic forward-only `computeSimulatedStatus`.
  - `validation.ts`: Zod schemas for all Phase 2 query/body inputs (incl. `max=50` quantity cap).
  - `users.ts` / `src/lib/http.ts`: added optional structured `details` field on `CoreError` responses.
- **REST API routes (`src/app/api/`):**
  - `GET /api/restaurants`, `GET /api/restaurants/[id]/menu`
  - `GET /api/cart`, `DELETE /api/cart`, `POST /api/cart/items`, `PATCH /api/cart/items/[dishId]`, `DELETE /api/cart/items/[dishId]`
  - `POST /api/orders/preview`, `GET /api/orders`, `POST /api/orders`, `GET /api/orders/[id]`, `POST /api/orders/[id]/cancel`
  - All Phase 2 routes require authentication via `resolveAuth`.
- **Tests:**
  - `tests/unit/phase2.test.ts` (13 tests)
  - `tests/integration/phase2.test.ts` (13 tests — includes TDD tests for `listOrders` concurrent cancel CAS, `confirmations -> profiles -> carts` lock order + concurrent `add_to_cart`/`place_order`, keeping constraints on last-item removal, and saving tightened constraints on guardrail-rejected `add`/`update`)
  - Plus Phase 1 tests: `tests/unit/core.test.ts` (15), `tests/unit/testDbGuard.test.ts` (4), `tests/integration/phase1.test.ts` (8)

### Verification Results
- `npx drizzle-kit generate --name cart_constraints` → **PASS** (`0001_cart_constraints.sql`).
- `npm run db:migrate` → **PASS** (`migrations applied successfully!`).
- `npm run typecheck` (`tsc --noEmit`) → **PASS** (`0` errors).
- `npm run test:unit` (`vitest run tests/unit`) → **PASS** (`3` files, `32/32` tests in `3.29s`).
- `npm run test:integration` (`vitest run tests/integration`, with `.env` loaded) → **PASS** (`2` files, `21/21` tests in `14.19s`).
- `npm run build` (`next build`) → **PASS** (all `14` dynamic API routes compiled and built).

### Important Security / Trust Limitation
- **Acknowledgement flags (`confirm_high_value`, `confirm_over_budget`) cannot prove a human agreed when an external MCP client sends them.** They guarantee explicit structured confirmation in code against accidental/unflagged ordering, and Genie's UI (Phase 4) will gate them behind an explicit human turn, but an external autonomous MCP client holds the bearer token and can pass those booleans directly.

### Deviations & Unfinished Items
- **Deviations:** Two test fixture assumptions in `tests/integration/phase2.test.ts` were adjusted after initial run caught real dataset behavior:
  - Tested `only_open=false` for closed restaurant `R013` with a `nonveg` user because `R013` (Street Food) has no `jain_friendly` dishes.
  - Filtered `findDish` in the `max_eta: 90` test to `restaurants.city = 'Bengaluru'` because the unconstrained query picked a dish from another city (where `travel_minutes > 90`).
  - Core logic was unchanged; no tests were weakened or skipped.
- **Unfinished / Not Started:** Phases 3–6 (MCP server, Genie agent & UI, evals) are intentionally not started.
