# Project Status — Phase 1

Updated: 2026-12-22

## Phase 1: Complete & Verified

### Git
- Initial commit `66ee6a6` pushed to `https://github.com/Guru-Dronacharya/Twiggy-Genie.git` (`main`).
- Confirmed `.env` is NOT committed (only `.env.example`).
- Phase 1 hardening: `updateProfileByUserId` now locks the profile row (`FOR UPDATE`) inside a transaction and writes only fields present in the request; concurrent partial-update test added.

### Built
- Renamed `Agent.md` → `AGENTS.md` and `docs/breif.md` → `docs/BRIEF.md`; initialized Git repository with `.gitignore` (excludes `.env` and `.env.*` except `.env.example`).
- Project config: `package.json`, `tsconfig.json`, `next.config.ts`, `drizzle.config.ts`, `vitest.config.ts`, `docker-compose.yml` (`postgres` on host port `5434`, `postgres-test` on host port `5433`), `.env.example`, `README.md`.
- Local `.env` created (gitignored, never committed).
- Database (`drizzle-orm/node-postgres` + `pg`):
  - `src/db/schema.ts`: `users`, `profiles`, `tokens`, `restaurants`, `dishes`, `carts`, `cart_items`, `confirmations`, `orders`, `order_items` with all PK/FK/`CHECK`/partial unique/`GIN` constraints.
  - `src/db/migrations/0000_init_schema.sql`: generated via `drizzle-kit generate --name init_schema` and applied cleanly to `twiggy_dev` and `twiggy_test`.
  - `src/scripts/seed.ts`: idempotent upsert from `data/restaurants.json` and `data/dishes.json`, preserving `R001`–`R120`, `D0001`–`D3000`, duplicate dish names, `spice_level = 0`, `allergens = []`, and prompt-injection descriptions verbatim.
- Core business logic (`src/core/`): `constants.ts`, `diet.ts`, `allergens.ts`, `auth.ts`, `users.ts`, `validation.ts`.
- Phase 1 API routes (API-only, no UI):
  - `POST /api/auth/signup` (201, `HttpOnly` cookie + token)
  - `POST /api/auth/login` (200, `HttpOnly` cookie + token)
  - `POST /api/auth/logout` (200, revokes token + clears cookie)
  - `GET / PUT / PATCH /api/profile` (200, scoped to authenticated user)
  - `POST /api/eval/token` (200, unauthenticated, returns `{"token":"..."}`, omitted/null `budget` → `NULL`, missing `allergens` → `[]`, case-insensitive city incl. `"Bangalore"`)
- Tests:
  - `tests/unit/core.test.ts` (15 tests)
  - `tests/unit/testDbGuard.test.ts` (4 tests)
  - `tests/integration/phase1.test.ts` (8 tests — guarded by `tests/helpers/testDb.ts`)

### Verification Results
- `docker compose up -d --wait` → **PASS** (`twiggy-postgres` healthy on `5434->5432`, `twiggy-postgres-test` healthy on `5433->5432`).
- `npx drizzle-kit generate --name init_schema` → **PASS** (10 tables generated).
- `npm run typecheck` (`tsc --noEmit`) → **PASS** (0 errors).
- `npm run test:unit` (`vitest run tests/unit`) → **PASS** (`2` files, `19/19` tests in `6.84s`).
- `npm run build` (`next build`) → **PASS** (all 5 dynamic API routes built cleanly).
- `npm run db:migrate` → **PASS** (`migrations applied successfully!`).
- `npm run db:seed` (run 1) → **PASS** (`Seeded 120 restaurants and 3000 dishes.`).
- `npm run db:seed` (run 2, idempotency check) → **PASS** (`Seeded 120 restaurants and 3000 dishes.`).
- Row counts in `twiggy_dev` → **`restaurants`: `120`, `dishes`: `3000`**.
- `npm run test:integration` (without `TEST_DATABASE_URL`) → **Refused as designed** (`Error: Refusing to run integration tests: TEST_DATABASE_URL is not set`).
- `npm run test:integration` (with `DATABASE_URL` + `TEST_DATABASE_URL` from `.env`) → **PASS** (`1` file, `8/8` tests in `9.99s`).
- Live smoke test (`next start -p 3000`):
  - `POST /api/eval/token` (`{"diet":"veg","allergens":["nuts"],"city":"Bangalore","budget":500}`) → **`HTTP 200`**, returned `twg_eval_...` token.
  - `GET /api/profile` (`Authorization: Bearer <token>`) → **`HTTP 200`**, returned fresh eval profile with `is_eval: true`, `city: "Bengaluru"`, `address_text: "Default Bengaluru Centre"`, `address_lat: 12.968`, `address_lng: 77.5871`, `diet: "veg"`, `allergens: ["peanut","tree_nut"]`, `default_budget_inr: 500`.

### Deviations from Plan
- Dev Postgres host port changed from `5432` to `5434` in `docker-compose.yml`, `.env.example`, and `README.md` to avoid conflict with the local Windows Postgres service on `5432`.
- Added `if (handle)` guard in `tests/integration/phase1.test.ts` teardown so missing `TEST_DATABASE_URL` refusal prints cleanly without a secondary `handle.close()` TypeError.

### Notes / Not Started
- Docker Desktop binary was located at `C:\Users\dronn\AppData\Local\Programs\DockerDesktop\resources\bin` (was not yet in the current shell session's `PATH`).
- `npm run test:integration` expects `TEST_DATABASE_URL` (and `DATABASE_URL`) exported into the shell environment.
- `npm install` reported 11 transitive audit advisories; not force-upgraded.
- Phases 2–6 have **not** been started.
