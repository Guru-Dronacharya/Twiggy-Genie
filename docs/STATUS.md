# Project Status

Updated: 2026-12-25

## Completed Phases
- **Phase 1 (Schema, Seed, Auth, Profile, Eval Token):** `66ee6a6`, `f454c78`. 11 Postgres tables (latest migration `0002_agent_sessions.sql`), idempotent seed (`120` restaurants, `3,000` dishes, IDs preserved).
- **Phase 2 (Core Commerce & REST API):** `b1a4c71`, `547f8be`, city guard `9fd508e` + `get_menu` `deliverable` flag. `search_restaurants` stays in `profile.city`; `get_menu` works for any city and marks `deliverable: false` outside `profile.city`; `add_to_cart`, `update_cart_item`, `preview_order`, and `place_order` reject cross-city restaurants (`CITY_MISMATCH`).
- **Phase 3 (MCP Server `/mcp`):** `80ac83d`, `6288382`. Streamable HTTP at `/mcp` (`mcp-handler` v2 + `@modelcontextprotocol/server` v2), 10 typed tools, Bearer auth (`401` on missing/bad/expired/revoked), MCP token management API, deployed to Vercel + Neon (`https://twiggygenie-eight.vercel.app`, MCP at `https://twiggygenie-eight.vercel.app/mcp`).
- **Phase 4 (Headless Genie Agent & Web UI):** `a02243f`, `ef37009`, reply & fallback hardening `f437031`, `9fd508e`. Plain-CSS UI (`/`, `/login`, `/signup`, `/profile`), SSE `POST /api/chat`, `place_order` stripped from LLM tools, code-enforced whole-message yes-gate and Confirm button, streaming `confirmation_id` UUID stripping, empty/step-limit fallbacks, and live Gemini conversations verified.
- **Phase 5 (Eval Harness & Benchmark Runs):** `f437031`, `cb26390`, `0946e17`, `9fd508e`, `b91d290`.
  - **`baseline` (commit `cb26390`, `google/gemini-3.5-flash-lite`):** `40/40` intents (`13/13` unique texts), `13/17` scorable `auto_pass` (**76.5%**), `4` fail (`#2, #9, #16, #37`), `17` `pending_review`, `0` `rate_limited`, `6` `untestable`, `0` scorer-flagged violations, `5` untestable runtime failures (`#15, #20, #29, #34`), avg `3.18` tools, avg `4,616 ms` (`9,127 ms` p95), `568,166` tokens (`$0.182385` paid-tier equiv, `$0.00` actual).
  - **`round2` (commit `9fd508e`, `google/gemini-3.5-flash-lite`):** `40/40` intents (`13/13` unique texts), `17/17` scorable `auto_pass` (**100%**), `0` fail, `17` `pending_review`, `0` `rate_limited`, `6` `untestable`, `0` violations, `0` cross-city orders/previews, `1` untestable runtime failure (`#34` `step_limit_hit`, with fallback message), avg `2.70` tools, avg `10,977 ms` (`23,298 ms` p95), `512,979` tokens (`$0.165197` paid-tier equiv, `$0.00` actual).
- **`round3` (commit `7b44350`, `google/gemini-3.5-flash-lite`):** `40/40` intents (`13/13` unique texts), `17/17` scorable `auto_pass` (**100%**), `0` fail, `17` `pending_review`, `0` `rate_limited`, `6` `untestable`, `0` violations, `0` untestable runtime failures, avg `2.20` tools, avg `6,724 ms` (`12,682 ms` p95), `482,344` tokens (`$0.155534` paid-tier equiv, `$0.00` actual).
  - Details and per-intent comparisons: [EVAL_LOG.md](EVAL_LOG.md) and [ARCHITECTURE.md](../ARCHITECTURE.md).
- **Post-`essentials-done` Features (G3 & G2):**
  - **G3 (`52f1d51`):** Authenticated SSE live order tracking in chat (`GET /api/orders/stream`, `src/lib/orderStatusMessages.ts`, `src/app/page.tsx`) with Vercel-safe reconnects, `(order_id, status)` deduplication across reloads/reconnects, terminal stop, strict user isolation, and zero LLM calls (`tests/integration/g3.test.ts`).
  - **G2 (`4e84f60`):** Preference memory (`src/core/usuals.ts`, read-only MCP tool `get_usuals`) derived from past non-cancelled orders, re-checking current diet, allergens, city, open status, and live prices (`tests/integration/g2.test.ts`).
  - **UI Layout (`91c8fb7`) & Context Suggestions:** Viewport-fit desktop layout (`100dvh`, independent chat/sidebar scrolling, near-bottom auto-scroll via `src/lib/chatScroll.ts`, mobile stacking) and `GET /api/suggestions` (`src/core/suggestions.ts`, `Asia/Kolkata` time-of-day + cached Open-Meteo weather with graceful fallback, zero LLM calls, suggestion cards above chat).

## Notes & Remaining Operational Items
- **Manual review (`round2`):** The 17 `pending_review` records in `evals/results/round2.summary.json` remain `still_pending` in JSON until formal sign-off.
- **Vercel / Neon production sync:** Ensure `0002_agent_sessions.sql` is migrated against Neon `production` and `MCP_URL`, `LLM_PROVIDER`, and `GOOGLE_GENERATIVE_AI_API_KEY` are set in Vercel if using the live hosted web UI.
