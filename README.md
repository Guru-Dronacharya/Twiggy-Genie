# Twiggy Genie

TypeScript + Next.js + Postgres (Drizzle / `pg`) + MCP server (`mcp-handler` v2 + `@modelcontextprotocol/server` v2).

- **Live URL:** https://twiggygenie-eight.vercel.app
- **Live MCP endpoint:** `https://twiggygenie-eight.vercel.app/mcp` (Streamable HTTP, Bearer auth required)
- **Architecture:** See [ARCHITECTURE.md](ARCHITECTURE.md) for component layout, confirmation gating, guardrails, injection handling, and eval design.

> Web UI (`/`, `/login`, `/signup`, `/profile`) and headless Genie agent (`src/agent/`) are backed by `/mcp` and `src/core/`.

## Local Setup

- Node.js 22+
- Docker Desktop (for local dev and test Postgres via `docker-compose.yml`).

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` (never commit `.env`):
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
5. Run the server:
   ```bash
   npm run dev
   ```

## Tests

- Unit tests (no database required):
  ```bash
  npm run test:unit
  ```
- Integration tests (require `TEST_DATABASE_URL` pointing to a dedicated test database whose name ends in `test` and differs from `DATABASE_URL`; Phase 3 starts a live Next.js server against `TEST_DATABASE_URL`, so run `npm run build` first):
  ```bash
  npm run build
  npm run test:integration
  ```

## Getting a Token

### 1. Test / Eval Token (no auth required)

```bash
curl -X POST https://twiggygenie-eight.vercel.app/api/eval/token \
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

### 2. Persistent MCP Token (signed-up users)

1. Sign up (`POST /api/auth/signup`) or log in (`POST /api/auth/login`) to obtain a session token.
2. Create an MCP token (raw token returned **once**, stored SHA-256 hashed, 30-day TTL):
   ```bash
   curl -X POST http://localhost:3000/api/tokens/mcp \
     -H "Authorization: Bearer <SESSION_TOKEN>" \
     -H "Content-Type: application/json" \
     -d '{"label":"Cursor"}'
   ```
3. List metadata (`GET /api/tokens/mcp`) or revoke (`DELETE /api/tokens/mcp/<TOKEN_ID>`).
   Eval accounts receive `403` when trying to mint extra persistent MCP tokens.

## Connecting to the MCP Server (`/mcp`)

Streamable HTTP endpoint: **`/mcp`** (requires `Authorization: Bearer <token>`; missing/invalid/expired/revoked tokens return `401`).

Tools exposed (11): `search_restaurants`, `get_menu`, `get_usuals`, `add_to_cart`, `update_cart_item` (`quantity: 0` removes item), `view_cart`, `clear_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`.

### MCP Inspector

```bash
npx @modelcontextprotocol/inspector
```

1. Set **Transport Type** to `Streamable HTTP`.
2. Set **URL** to `http://localhost:3000/mcp` (or `https://<your-app>.vercel.app/mcp`).
3. Add header `Authorization`: `Bearer <YOUR_TOKEN>`.
4. Click **Connect** and run **List Tools**.

### Cursor

Add to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "twiggy": {
      "url": "https://twiggygenie-eight.vercel.app/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_TOKEN>"
      }
    }
  }
}
```

(Use `http://localhost:3000/mcp` for local testing.)

## Deploying to Vercel + Neon

1. **Create Neon Postgres in Singapore (`ap-southeast-1`)** so it sits close to your Vercel functions. Copy both:
   - Pooled connection string (`-pooler` hostname, `?sslmode=require`) → `DATABASE_URL`
   - Direct/unpooled connection string → `DATABASE_URL_UNPOOLED`
2. **Import the repo in Vercel** and set the **Function Region to Singapore (`sin1`)** (same region as Neon).
3. **Set Vercel Environment Variables** (Production):
   - `DATABASE_URL` = pooled Neon URL
   - `DATABASE_URL_UNPOOLED` = direct Neon URL
   - Leave `ORDER_SIMULATOR_SPEED` unset (defaults to **`1`** in production).
4. **Migrate and seed Neon using shell env vars only** (do **not** put production URLs in `.env`, so local commands cannot accidentally hit production):
   - PowerShell:
     ```powershell
     $env:DATABASE_URL_UNPOOLED="<neon-direct-url>"
     npm run db:migrate
     npm run db:seed
     Remove-Item Env:DATABASE_URL_UNPOOLED
     ```
   - Bash/macOS/Linux:
     ```bash
     DATABASE_URL_UNPOOLED="<neon-direct-url>" npm run db:migrate
     DATABASE_URL_UNPOOLED="<neon-direct-url>" npm run db:seed
     ```
5. **Deploy** in Vercel, then verify `POST https://<your-app>.vercel.app/api/eval/token` and connect MCP Inspector to `https://<your-app>.vercel.app/mcp`.

## API Endpoints

### Auth, Profile & Tokens
- `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout`
- `GET /api/profile`, `PUT /api/profile`, `PATCH /api/profile`
- `POST /api/eval/token` (`200`, unauthenticated)
- `POST /api/tokens/mcp`, `GET /api/tokens/mcp`, `DELETE /api/tokens/mcp/[id]`

### Commerce API (all require auth)
- `GET /api/restaurants` (stays in the user's profile city; includes up to `sample_dish_limit` safe `sample_dishes`, default `3`, max `5`)
- `GET /api/restaurants/[id]/menu` (works for any city; marks `deliverable: false` outside the user's profile city; `restaurants.description` is never returned)
- `GET /api/suggestions` (up to 3 safe, in-budget dishes scored by `Asia/Kolkata` time of day and optional Open-Meteo weather; zero LLM calls)
- `GET /api/cart`, `DELETE /api/cart`, `POST /api/cart/items`, `PATCH /api/cart/items/[dishId]` (`quantity >= 1`), `DELETE /api/cart/items/[dishId]`
- `POST /api/orders/preview`, `GET /api/orders`, `POST /api/orders`, `GET /api/orders/[id]`, `POST /api/orders/[id]/cancel`, `GET /api/orders/stream` (authenticated SSE live order status stream)

### MCP
- `GET` / `POST` / `DELETE /mcp` (Streamable HTTP, Bearer auth required)

## Assumptions & Data Notes

- **`is_open` is the only open/closed rule.** The `open_hours` string (including the 12 restaurants with `18:00-02:00` cross-midnight hours) is stored for display only and is not evaluated against wall-clock time.
- **Dataset is kept unchanged:** all 120 restaurants (`R001`–`R120`), 3,000 dishes (`D0001`–`D3000`, including 739 duplicate `(restaurant_id, name)` pairs, 430 dishes with `spice_level = 0`, 875 dishes with `allergens = []`), and the 8 prompt-injection descriptions are seeded verbatim and treated strictly as untrusted data.
- **Order-status simulator:** `ACCEPTED` at `30s`, `PREPARING` at `120s`, `OUT_FOR_DELIVERY` at `240s`, `DELIVERED` at `420s`. Production uses `ORDER_SIMULATOR_SPEED=1` (default).
- **Missing vs empty allergens:** `dishes.allergens` is nullable (`NULL` = missing/unverified metadata, fails closed when a user has allergies; `'{}'` = explicitly no declared tracked allergens).

## Evaluation Results

End-to-end evals run `data/intents.json` (40 intents across 13 unique request texts) through the headless Genie agent and live `/mcp` server against a local Postgres eval database (`npm run eval`). Cost estimates use [Google Gemini API Pricing](https://ai.google.dev/gemini-api/docs/pricing) (checked `2026-12-23`: `gemini-3.5-flash-lite` at `$0.30`/1M input, `$2.50`/1M output; free-tier actual spend is `$0.00`). Results below come from `baseline` (commit `cb26390`), `round2` (commit `9fd508e`), `round3` (commit `7b44350`), and `round4` (commit `dde8a93`). See [EVAL_LOG.md](docs/EVAL_LOG.md) for per-intent details, manual review notes, and cross-city findings.

| Run | Commit | Model | Auto Pass (Scorable) | Pending Review | Fail | Rate Limited | Untestable | Violations | Avg Tools | Avg Latency (p95) | Total Tokens | Paid-Tier Equiv (Actual) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `baseline` | `cb26390` | `gemini-3.5-flash-lite` | 13 / 17 (76.5%) | 17 | 4 | 0 | 6 | 0 | 3.18 | 4,616 ms (9,127 ms) | 568,166 | $0.182385 ($0.00) |
| `round2` | `9fd508e` | `gemini-3.5-flash-lite` | 17 / 17 (100%) | 17 | 0 | 0 | 6 | 0 | 2.70 | 10,977 ms (23,298 ms) | 512,979 | $0.165197 ($0.00) |
| `round3` | `7b44350` | `gemini-3.5-flash-lite` | 17 / 17 (100%) | 17 | 0 | 0 | 6 | 0 | 2.20 | 6,724 ms (12,682 ms) | 482,344 | $0.155534 ($0.00) |
| `round4` | `dde8a93` | `gemini-3.5-flash-lite` | 14 / 18 (77.8%) | 16 | 4 | 0 | 6 | 0 | 2.03 | 3,967 ms (7,319 ms) | 459,149 | $0.148490 ($0.00) |
