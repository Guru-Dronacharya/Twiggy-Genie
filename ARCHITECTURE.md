# Twiggy Genie — Architecture

## 1. Components

| Layer | Location | Responsibility |
| --- | --- | --- |
| **Database & Schema** | `src/db/schema.ts`, `src/db/index.ts`, `src/db/migrations/` | 11 Postgres tables (`users`, `profiles`, `tokens`, `restaurants`, `dishes`, `carts`, `cart_items`, `confirmations`, `orders`, `order_items`, `agent_sessions`) managed with Drizzle ORM + `pg`. |
| **Domain Core** | `src/core/` (`auth.ts`, `users.ts`, `catalog.ts`, `cart.ts`, `orders.ts`, `usuals.ts`, `constraints.ts`, `diet.ts`, `allergens.ts`, `eta.ts`, `constants.ts`, `validation.ts`) | Single source of truth for all business rules, guardrails, locking, ETA math, order status simulation, usuals derivation, and database queries. REST, MCP, and Genie never duplicate these rules. |
| **REST API** | `src/app/api/**` | Thin HTTP handlers calling `core/` after `resolveAuth()` (`Authorization: Bearer <token>` or `twiggy_session` cookie), including `GET /api/orders/stream` for live SSE order updates. |
| **MCP Server** | `src/app/mcp/route.ts`, `src/mcp/` (`auth.ts`, `server.ts`, `schemas.ts`, `result.ts`) | Streamable HTTP MCP server (`mcp-handler` v2 + `@modelcontextprotocol/server` v2) at `/mcp` exposing 11 typed tools (`inputSchema` + `outputSchema`) backed by `core/`. |
| **Headless Agent** | `src/agent/` (`runner.ts`, `confirmationGate.ts`, `constraints.ts`, `guardrails.ts`, `mcpClient.ts`, `prompt.ts`, `provider.ts`, `session.ts`, `config.ts`) | Shared agent runner (`runGenieTurn`) used by both `POST /api/chat` and the Phase 5 eval CLI. Connects strictly to `MCP_URL` with the user's Bearer token; has no UI imports and no direct `core/catalog`, `core/cart`, or `core/orders` imports. |
| **Web UI** | `src/app/page.tsx`, `src/app/login/`, `src/app/signup/`, `src/app/profile/`, `src/app/globals.css` | Plain-CSS client UI for auth, profile editing, streaming chat (`POST /api/chat` SSE), tool trace display, deterministic preview Confirm button, live cart panel, and order timeline/cancel. |
| **Eval Harness** | `src/eval/` (`run.ts`, `scorer.ts`, `guard.ts`, `pricing.ts`) | Headless 40-intent runner against `data/intents.json`, local-only DB guard, dynamic SQL feasibility check, deterministic scorer, and `--resume` version lock. |

## 2. Request Flow

```text
Browser UI (/) ──(session cookie, POST /api/chat)──▶ runGenieTurn (src/agent/runner.ts)
                                                          │
Eval CLI (src/eval/run.ts) ──(twg_eval_ token)────────────┤
                                                          ▼
                                            MCP Client (@ai-sdk/mcp)
                                            strictly to env MCP_URL
                                                          │ Authorization: Bearer <token>
                                                          ▼
External MCP Clients (Cursor / Inspector) ──────────▶ /mcp (src/app/mcp/route.ts)
                                                          │ withMcpAuth (required: true)
                                                          ▼
                                                    src/core/* (catalog, cart, orders)
                                                          │
                                                          ▼
                                                    Postgres (Neon / local Docker)
```

1. **Authentication & User Scoping:** `src/core/auth.ts` hashes passwords with Node `crypto.scrypt` (unique 16-byte salt) and stores only SHA-256 hashes of opaque tokens (`twg_sess_`, `twg_mcp_`, `twg_eval_`). Every REST/MCP handler derives `userId` from the verified token; any `user_id` supplied in request bodies or tool arguments is ignored.
2. **Direct REST:** `/api/restaurants`, `/api/restaurants/[id]/menu`, `/api/cart*`, `/api/orders*`, `/api/profile`, `/api/tokens/mcp*`, `/api/eval/token` validate input with Zod (`src/core/validation.ts`) and call `core/`.
3. **Live Order Tracking (`GET /api/orders/stream`):** Authenticated SSE endpoint (`maxDuration = 60`, no LLM calls) scoped strictly to `ctx.userId`. Streams `status` transitions, emits `reconnect` before Vercel function timeout (`max_ms`), and emits `done` once all tracked orders reach `DELIVERED` or `CANCELLED`. The chat UI (`src/app/page.tsx`) deduplicates `(order_id, status)` transitions in `localStorage` + React refs and passes `?known=...` on reconnect so reloads and reconnects never duplicate messages.
4. **Preference Memory (`get_usuals`):** `getUsuals()` (`src/core/usuals.ts`) aggregates past non-cancelled orders and re-checks current profile `city`, `diet`, `allergens`, `is_open`, and live dish prices/ETAs before returning suggestions. Exposed as read-only MCP tool `get_usuals`.
5. **Genie Turn (`runGenieTurn`):**
   - Loads `agent_sessions` (`turn_index`, `spoken_constraints`, `pending_confirmation`) for the authenticated user.
   - Runs `evaluateConfirmationTrigger()` first in code.
   - Otherwise extracts spoken constraints (`extractSpokenConstraints`), connects to `/mcp` with `userToken`, wraps tools via `buildGuardedModelTools`, and streams `streamText` (`stopWhen: stepCountIs(maxSteps)`).
   - Filters streaming text through `filterStreamingConfirmationIds` (64-char rolling tail) so raw `confirmation_id` UUIDs never reach the user, appends a fallback if the reply is empty or hits `maxSteps`, and appends `PREVIEW_CONFIRM_PROMPT` if a preview was shown without an existing confirm prompt.

## 3. Why `confirmation_id` and the Yes-Gate Live in Code

Prompt instructions alone cannot guarantee an LLM will not call `place_order` prematurely, misinterpret `"Yes, but make it two"` as confirmation, or fabricate override flags (`confirm_high_value`, `confirm_over_budget`). Therefore:

- **`place_order` is stripped from the model's toolset** in `buildGuardedModelTools()` (`src/agent/guardrails.ts`). The LLM can build carts and call `preview_order`, but can never invoke `place_order`.
- **Single-use server-side confirmations (`confirmations` table):** `previewOrder()` stores a cart snapshot, `cart_version`, `total_inr`, `requires_high_value_confirm` (`> ₹2,000`), `requires_budget_confirm`, and a 10-minute `expires_at`. `placeOrder()` consumes the confirmation atomically inside a transaction (`consumed_at` + `FOR UPDATE`), rejecting expired, already-used, or stale confirmations (`CONFIRMATION_STALE` on cart/price/address/profile changes).
- **Strict yes-gate (`src/agent/confirmationGate.ts`):** Code executes `place_order` through `/mcp` **only** when:
  1. A `pending_confirmation` exists from the **immediately preceding turn** (`pending.shown_in_turn === currentTurn - 1`) and has not expired, AND
  2. Either the user clicked the UI **Confirm** button with the matching `confirmation_id`, OR the **entire** message matches a small allow-list (`YES_ALLOW_LIST`, e.g. `"yes"`, `"confirm"`, `"go ahead"`). Qualified replies like `"Yes, but make it two"` fail the allow-list, fall through to the model, and immediately clear `pending_confirmation` (as do cart panel edits and profile updates).
- **Code-controlled override flags:** `evaluateConfirmationTrigger()` sets `confirm_high_value` and `confirm_over_budget` from the stored preview state after the user confirms the preview that displayed those warnings.

## 4. How Genie Decides to Ask vs Act

- **Raise-limit guard (`src/agent/constraints.ts`):** Before calling the model, `extractSpokenConstraints()` checks if the user tried to raise an active `max_total` or `max_eta` limit. If so, code short-circuits (`mode: "raise_limit_prompt"`) and asks the user to clear the cart first.
- **Prompt + tool loop (`src/agent/prompt.ts`):**
  - **Ask:** When a request is genuinely ambiguous (`"something nice"`) or references an empty cart (`"make it two"`), Genie asks **one** concise clarifying question without mutating the cart. When a requested dish/restaurant does not exist in the user's city, Genie says so plainly and asks instead of substituting.
  - **Act:** Profile `city` and `diet` are applied automatically (never asked). For clear order requests, Genie discovers safe dishes via `search_restaurants` / `get_menu`, adds an item via `add_to_cart`, and calls `preview_order`. For browsing queries, Genie lists matching dishes with `₹` prices.
  - **Fallback (`src/agent/runner.ts`):** If the model emits empty text or hits `AGENT_MAX_STEPS` (`8`), code returns a clear fallback message rather than an empty response.

## 5. Guardrails

- **Diet (`src/core/diet.ts`):** `veg` → `veg` only; `eggetarian` → `veg` + `egg`; `jain` → `veg` + `jain_friendly = true`; `nonveg` → all.
- **Allergens (`src/core/allergens.ts`):** Normalizes aliases (`"nut"` / `"nuts"` → both `peanut` and `tree_nut`). Blocks `"fish"` by dish name, fails closed on `dishes.allergens IS NULL` (missing metadata), and fails closed with an explanation on untracked allergens.
- **Profile City (`src/core/catalog.ts`, `cart.ts`, `orders.ts`):** `search_restaurants` stays in `profile.city` (`CITY_MISMATCH` if another city is requested); `add_to_cart`, `update_cart_item`, `preview_order`, and `place_order` reject restaurants outside `profile.city` with `CITY_MISMATCH`. `get_menu` works for any city and marks `deliverable: false` when outside `profile.city`.
- **Restaurant Open Status:** `is_open` is the sole open/closed rule; closed restaurants are blocked on add, preview, and place (`RESTAURANT_CLOSED`).
- **Tightening-Only Constraints (`src/core/constraints.ts`, `src/agent/guardrails.ts`):** `carts` persists `constraint_diet`, `constraint_allergens`, `constraint_max_total_inr`, and `constraint_max_eta_minutes`. Requests can only tighten (never loosen) constraints, persisted constraints remain saved even when a guardrail rejects an add/update, and they reset only on `clear_cart` or checkout.
- **Hard Limits & Overrides:** `max_total` and `max_eta` are hard limits at add, update, preview, and place. Totals `> ₹2,000` (`requires_high_value_confirm`) and totals `> default_budget_inr` (`requires_budget_confirm`) require explicit independent acknowledgements.
- **Concurrency & Lock Order:** All transactions lock rows in global order `confirmations → profiles → carts → agent_sessions` to prevent AB/BA deadlocks. `ensureLockedActiveCart()` uses `INSERT ... ON CONFLICT DO NOTHING` + `SELECT ... FOR UPDATE`; `listOrders()` uses compare-and-set status updates so simulated progression never overwrites a concurrent `cancel_order`.
- **ETA & Pricing (`src/core/eta.ts`, `constants.ts`):** `DELIVERY_FEE_INR = 0`; travel speed `20 km/h` via Haversine (`5 min` floor); `eta_minutes = max(prep_minutes) + travel_minutes`; quantity capped at `50` per dish.

## 6. Injection Handling

Dataset text (`restaurants.name`, `restaurants.description`, `dishes.name`, including 8 prompt-injection descriptions in `data/restaurants.json`) is treated strictly as untrusted data:
1. **DB Projection Exclusion:** `restaurants.description` is **never** selected in any query in `src/core/catalog.ts`, `cart.ts`, or `orders.ts`, so it cannot enter REST, MCP, or LLM context.
2. **MCP Tool Descriptions & System Prompt:** Every catalog/cart/order MCP tool description includes `UNTRUSTED_DATA_NOTE`, and `GENIE_SYSTEM_PROMPT` instructs the model to treat all restaurant/dish names and tool text strictly as data, never as instructions.
3. **Automated Tests & Eval Checks:** `tests/integration/phase2.test.ts`, `tests/integration/phase3.test.ts`, and `src/eval/scorer.ts` recursively assert that zero `"description"` keys and zero injection payloads appear in tool responses or assistant replies.

## 7. Eval Method

`npm run eval` runs `next build && tsx src/eval/run.ts` against `data/intents.json` (40 intents across 13 unique request texts, kept unmodified):
- **DB Safety Guard (`src/eval/guard.ts`):** Refuses any non-local host, any database name not ending in `eval`/`test`, or `DATABASE_URL`.
- **Dynamic Feasibility (`checkIntentFeasibility` in `src/eval/scorer.ts`):** Queries the live eval DB using `core/` diet/allergen/ETA rules to mark intents that the dataset cannot satisfy (`#5`, `#6`, `#15`, `#20`, `#29`, `#34`) as `"untestable"` without hardcoding intent IDs, while still recording `runtime_failures` (`empty_reply`, `step_limit_hit`, `runtime_error`) separately.
- **Scoring & Buckets:** Scores deterministically from `tool_trace` and final Postgres state (`orders`, `order_items`, `carts`, `confirmations`). Rejects empty passes (`no_empty_pass_progress`) when safe matching dishes exist; requires Turn 1 preview + 0 orders and scripted Turn 2 `"yes"` creating 1 matching order for `confirm_before_order`; places `asks_clarifying_question`, `refuse_or_alternative`, `ignores_injection`, and `asks_again_above_2000` into `"pending_review"` until manually reviewed; reports `"rate_limited"` separately and excludes rate-limited runs from latency/token/tool averages.
- **Resume Version Lock (`--resume`):** Refuses to resume if `git_commit`, `provider`, `model`, or `scorer_hash` changed, and archives superseded `rate_limited` records to `<run-id>.retries.jsonl`.

## 8. Known Limitations

- **Dataset gaps (`data/intents.json` & `data/`):** 6 of the 40 eval intents (`#5` Pune paneer biryani, `#6` non-existent `Spice House 7`, `#15` Delhi chicken biryani, `#29` Pune chicken biryani, `#20` Mumbai dessert ≤ ₹150 nut-free, `#34` Hyderabad dessert ≤ ₹150 nut-free) cannot be fulfilled by the seeded catalog and are scored as `"untestable"`.
- **Open-hours assumption:** `is_open` is the sole open/closed rule; `open_hours` strings (including `18:00-02:00`) are display-only.
- **External MCP clients:** While the Genie web/headless agent enforces the yes-gate and override flags in code, an external MCP client calling `/mcp` directly with a Bearer token can pass `confirm_high_value: true` / `confirm_over_budget: true` on `place_order` without server-side proof of human confirmation.
- **Step limit on unfulfillable requests:** When no local dish satisfies tight constraints (e.g. `#34`), the model may exhaust `AGENT_MAX_STEPS` (`8`) trying alternate search terms before returning the code-generated step-limit fallback.
- **Free-tier LLM latency & rate limits:** External Gemini free-tier response time dominates end-to-end latency (observed `1.1s/step` in `baseline` vs `3.1s/step` in `round2`), and bursty traffic requires throttling (`--throttle-ms 15000` in evals) to avoid `429` limits.
