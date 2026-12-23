# Project Status — Phase 4

Updated: 2026-12-22

## Phases 1–3: Approved, Deployed & Pushed
- Phase 1: `66ee6a6`, `f454c78`.
- Phase 2: `b1a4c71`, `547f8be`.
- Phase 3: `80ac83d`, live doc cleanup `6288382`.
- Live URL: `https://twiggygenie-eight.vercel.app` (MCP at `https://twiggygenie-eight.vercel.app/mcp`).

## Phase 4: Hardened & Verified (Mock Tests Green; Live LLM Conversations Next)

### Constraint & Compaction Fixes (Test-First)
- **`src/agent/constraints.ts`:**
  - Time phrases (`"within 30 minutes"`, `"under 45 min"`, `"at most 20 mins"`) are extracted first and stripped from `textForBudget` (plus negative lookahead), so they never set `max_total`.
  - Allergen extraction now captures comma/`and`/`or` lists (`"no peanuts or soy"`, `"allergic to peanuts and dairy"`, `"without gluten, soy, or tree nuts"`) and `"<allergen(s)> allergy/allergies"` phrases (`"I have a peanut allergy"`).
  - Diet extraction skips negated forms (`"non-vegetarian"`, `"non vegetarian"`, `"not vegetarian"`, `"non-veg"`, `"not jain"`), and also matches bare `"veg"`.
- **`src/agent/guardrails.ts`:**
  - Removed `.slice(0, 12)` from `get_menu` compaction; all safe dishes are returned in compact form (`id`, `name`, `price`, `veg_type`, `jain_friendly`, `spice_level`, `allergens`, `eta_minutes`, `rating`).

### Built
- **Packages:** `ai@^7.1.18`, `@ai-sdk/react@^4.0.214`, `@ai-sdk/mcp@^2.0.121`, `@ai-sdk/google@^4.0.148`, `@ai-sdk/groq@^4.0.101` (natively compatible with `zod@4.6.7`).
- **Migration (`src/db/migrations/0002_agent_sessions.sql`):** added `agent_sessions` (`id`, `user_id`, `turn_index`, `spoken_constraints`, `pending_confirmation`, timestamps) for tamper-proof server-side confirmation gating.
- **Invalidation hooks in `src/core/`:**
  - `cart.ts`: `addToCart`, `updateCartItem`, `removeFromCart`, `clearCart` clear `agent_sessions.pending_confirmation`; `clearCart` also resets `spoken_constraints`.
  - `orders.ts`: `placeOrder` clears `pending_confirmation` and resets `spoken_constraints`.
  - `users.ts`: `updateProfileByUserId` clears `pending_confirmation`.
- **Headless Agent (`src/agent/`, zero UI imports, zero `core/catalog`/`core/cart`/`core/orders` imports):**
  - `config.ts`: strict `MCP_URL` env var (never trusts request `Host` header), `LLM_PROVIDER` (`google` default, `groq` supported), `LLM_MODEL` (defaults: `gemini-3.5-flash-lite` for Google, `openai/gpt-oss-120b` for Groq), `AGENT_MAX_STEPS=8`, `AGENT_MAX_RETRIES=2`.
  - `provider.ts`: server-side model factory + `429` rate-limit detection/retry helper.
  - `mcpClient.ts`: connects strictly to `/mcp` via `@ai-sdk/mcp` `createMCPClient` with the user's Bearer token.
  - `constraints.ts`: spoken constraint extraction, tightening-only merge with model args, and raised-limit refusal prompt (asks to clear cart first).
  - `confirmationGate.ts`: strict whole-message allow-list for verbal `"yes"`, immediate-next-turn rule (`pending.shown_in_turn === currentTurn - 1`), Confirm button match, and code-computed `confirm_high_value` / `confirm_over_budget`.
  - `guardrails.ts`: **strips `place_order` so the LLM never sees it**, injects merged spoken constraints, clears pending confirmation on cart mutations, resets spoken constraints on `clear_cart`, compacts verbose tool results for free-tier token budgets.
  - `prompt.ts`: concise system prompt (1 clarifying question when ambiguous, multi-turn edits, untrusted data handling).
  - `session.ts`: DB persistence for `agent_sessions`.
  - `runner.ts`: shared headless entry point (`runGenieTurn`); executes `place_order` directly in code through `/mcp` when approved, trims history to last 10 messages, uses `stopWhen: stepCountIs(maxSteps)`, catches AI SDK v7 stream-level `429` via `onError`, and emits structured JSON turn telemetry (`input_tokens`, `output_tokens`, `total_tokens`, `tool_calls`, `latency_ms`, `rate_limited`).
- **Chat API Routes:**
  - `POST /api/chat` (`export const maxDuration = 60;`, SSE stream of text deltas, `tool_trace`, `session`, `order`, `meta`).
  - `GET / POST /api/chat/session`.
- **Plain-CSS Web UI:**
  - `src/app/globals.css`, `src/app/layout.tsx`
  - `/login`, `/signup`, `/profile` (profile fields + Sign Out only, no MCP token UI)
  - `/` (Genie streaming chat, visible tool-call trace, deterministic Preview Confirmation Card with **Confirm & Place Order** button, Live Cart panel that cancels pending confirmation on edits, Order Status panel with timeline + Cancel button, New Chat, Profile, Sign Out).
- **Hardening:** Redacted raw Postgres URLs from `tests/helpers/testDb.ts` parse errors.
- **Tests:**
  - `tests/unit/agent.test.ts` (10 tests)
  - `tests/integration/phase4.test.ts` (6 tests, `MockLanguageModelV4` + live `/mcp` server)
  - Updated `tests/integration/phase1.test.ts` table count assertion (`10` → `11` for `agent_sessions`).

### Verification Results
- `npx drizzle-kit generate --name agent_sessions` → **PASS** (`0002_agent_sessions.sql`).
- `npm run typecheck` (`tsc --noEmit`) → **PASS** (`0` errors).
- `npm run test:unit` → **PASS** (`4` files, `45/45` tests in `6.55s`).
- `npm run test:integration` → **PASS** (`4` files, `34/34` tests in `31.65s`: `phase1`: `8/8`, `phase2`: `13/13`, `phase3`: `7/7`, `phase4`: `6/6`).
- `npm run build` (`next build`) → **PASS** (all `21` routes compiled and built).

### Deviations & Unfinished Items
- **Deviations:**
  - Used a typed SSE stream from `POST /api/chat` backed by `streamText` in `src/agent/runner.ts` rather than `useChat`/`DefaultChatTransport` to keep `tool_trace`, deterministic `pending_confirmation` preview card updates, and live cart/order refreshes explicit with minimal coupling to AI SDK v7 UI-transport internals.
  - Added `onError` + `maxRetries` on `streamText` after `phase4.test.ts` caught that AI SDK v7 absorbs stream-level `429` errors internally instead of throwing out of `textStream`.
- **Unfinished:**
  - **5 real LLM conversations** (`"make it two"`, a swap, an ambiguous request, `"yes, but make it two"`, and full ordering flow) could **not** run yet because no `GOOGLE_GENERATIVE_AI_API_KEY` or `GROQ_API_KEY` is configured in `.env` or the shell environment. Ready to run as soon as the user adds a key to `.env`.
  - **Neon `production` migration:** `0002_agent_sessions.sql` must be applied (`npm run db:migrate`) against Neon before using the Phase 4 web UI on Vercel.
  - **Security hygiene note:** During an initial test run before `testDb.ts` was updated to redact URLs, a quoted `DATABASE_URL` parse error appeared in local tool output (not committed or printed to chat). Consider rotating the Neon password in the Neon Console when convenient.
  - Phase 5 (evals) is intentionally not started.
