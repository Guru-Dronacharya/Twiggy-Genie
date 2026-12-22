# Project Status — Phase 3

Updated: 2026-12-22

## Phase 1 & Phase 2: Approved & Pushed
- Phase 1: `66ee6a6` (initial setup, schema, seed, auth, profile, eval token) + `f454c78` (concurrent profile update lock + Section 6 tests).
- Phase 2: `b1a4c71` (commerce core, REST API, persisted cart constraints, simulator, tests) + `547f8be` (CAS `listOrders`, global lock order `confirmations -> profiles -> carts`, cart constraint persistence on remove-last / rejected add/update).
- `.env` confirmed gitignored and never committed.

## Phase 3: Complete & Deployed Live

- **Live URL:** `https://twiggygenie-eight.vercel.app`
- **Live MCP endpoint:** `https://twiggygenie-eight.vercel.app/mcp`
- **Neon `production` catalog verified (read-only):** `restaurants = 120`, `dishes = 3000`.
- **Live smoke test passed:**
  - `POST /mcp` without auth → `401`
  - `POST /mcp` with bad token → `401`
  - `POST /api/eval/token` → `200` (`twg_eval_...`)
  - `GET /api/profile` → `200` (`Bengaluru`, `veg`, `["peanut"]`, `default_budget_inr: 500`)
  - Real `@modelcontextprotocol/client` v2 over Streamable HTTP → `listTools()` returned all `10` tools; `search_restaurants` returned safe `sample_dishes` with `has description key: false`; `view_cart` returned `items: 0`.
- **Neon CLI cleanup:** Removed unused `neon.ts` and uninstalled unused `@neon/config` and `@neon/env` (kept `.neon` in `.gitignore` for local CLI link file).

### Built
- **Packages (v2):** `mcp-handler@^2.6.0`, `@modelcontextprotocol/server@^2.6.0`, `zod@^4.6.7`, and dev dep `@modelcontextprotocol/client@^2.6.0`.
- **Core updates (`src/core/`):**
  - `errors.ts`: extracted `CoreError` to keep zero circular imports between `auth.ts` and `users.ts` (re-exported from `users.ts`).
  - `validation.ts`: migrated cleanly to Zod v4 (`code: "custom"`, `z.email()`, `z.uuid()`); added `createMcpTokenSchema` and `sample_dish_limit` (`1..5`).
  - `auth.ts`: added `createMcpToken` (blocks eval users with `403 EVAL_USER_FORBIDDEN`, returns `twg_mcp_...` once, SHA-256 hash stored, 30-day TTL), `listMcpTokens` (metadata only, no hash), and `revokeMcpTokenById` (scoped to `userId` and `kind='mcp'`).
  - `catalog.ts`: `searchRestaurants` now returns `sample_dishes` (default `3`, max `5`, sorted by rating DESC) with `id`, `name`, `price`, `veg_type`, `jain_friendly`, `spice_level`, `prep_minutes`, `eta_minutes`, `rating`, `allergens`.
  - `cart.ts`: added `setCartItemQuantity` (`quantity: 0` removes while keeping persisted constraints; REST `PATCH` keeps `quantity >= 1`).
- **Neon pooled/unpooled readiness:**
  - `src/db/index.ts`: serverless-safe `pg.Pool` (`max: 5`, `idleTimeoutMillis: 10_000`, `connectionTimeoutMillis: 10_000`).
  - `drizzle.config.ts` & `src/scripts/seed.ts`: prefer `DATABASE_URL_UNPOOLED || DATABASE_URL` so DDL migrations and seeding use the direct Neon URL while runtime uses pooled `DATABASE_URL`.
- **MCP server (`src/mcp/` + `src/app/mcp/route.ts`):**
  - Streamable HTTP mounted directly at **`/mcp`** (`basePath` removed in `mcp-handler` v2), wrapped in `withMcpAuth(handler, verifyMcpToken, { required: true })`, exporting `GET`, `POST`, `DELETE` (missing/bad/expired/revoked tokens return `401`).
  - 10 registered tools via `server.registerTool(...)`, each with typed Zod v4 `inputSchema` & `outputSchema`, calling `core/` only, deriving `userId` strictly from `ctx.http?.authInfo?.extra?.userId`:
    `search_restaurants`, `get_menu`, `add_to_cart`, `update_cart_item`, `view_cart`, `clear_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.
  - `runMcpTool` maps `CoreError` / `ZodError` → `{ isError: true, content }` with structured `{ code, message, details? }` and internal errors → logged server-side with `error_id`, returning generic `INTERNAL_ERROR` (zero stack/SQL/secret leaks).
  - Tool descriptions explicitly coach agents to pass spoken constraints, show preview and obtain explicit `'yes'` before `place_order`, set ack flags only after user agreement, and treat restaurant/dish text as untrusted data.
- **MCP token management REST routes:**
  - `POST /api/tokens/mcp` (`201`, non-eval users only), `GET /api/tokens/mcp` (metadata only), `DELETE /api/tokens/mcp/[id]` (owner-only, foreign/missing → `404`).
- **Tests:**
  - `tests/integration/phase3.test.ts` (7 tests): real HTTP `@modelcontextprotocol/client` v2 against a live `next start` server pointed at `TEST_DATABASE_URL`, covering `401` rejections, valid `eval` and `mcp` token acceptance, token create/list/revoke lifecycle, all 10 tool schemas & descriptions, end-to-end execution (incl. `sample_dishes` and `quantity: 0` removal), SDK invalid-argument errors (`isError: true`, no crash/leak), invalid/expired/reused/foreign `confirmation_id` on `place_order`, cross-user isolation, and injection sweep across all 8 injected restaurants.
- **Docs:** Updated `README.md` (eval & MCP token guides, MCP Inspector, Cursor `mcp.json`, Singapore Vercel + Neon deploy guide with shell-only migrate/seed URLs and `ORDER_SIMULATOR_SPEED=1` in production).

### Verification Results
- `npm run typecheck` (`tsc --noEmit`) → **PASS** (`0` errors).
- `npm run test:unit` → **PASS** (`3` files, `32/32` tests in `6.43s`).
- `npm run build` (`next build`) → **PASS** (all `17` dynamic routes including `/mcp`, `/api/tokens/mcp`, `/api/tokens/mcp/[id]`).
- `npm run test:integration` → **PASS** (`3` files, `28/28` tests in `42.98s`: `phase1`: `8/8`, `phase2`: `13/13`, `phase3`: `7/7`).

### Important Security / Trust Limitation
- Acknowledgement flags (`confirm_high_value`, `confirm_over_budget`) cannot prove a human agreed when an external MCP client sends them; Genie's UI (Phase 4) will gate them behind an explicit human turn.

### Deviations & Unfinished Items
- **Deviations:** Extracted `src/core/errors.ts` (tiny class move, re-exported from `src/core/users.ts`) to avoid a circular import between `auth.ts` and `users.ts`. Also added optional `constraints` param to `removeFromCart` so `update_cart_item` with `quantity: 0` preserves any newly tightened constraints passed alongside removal.
- **Unfinished / Next:** Phases 4–6 (Genie agent & web UI, evals) are intentionally not started.
