# Twiggy Genie — Phase 5 Eval Log

All evaluations run end-to-end via `npm run eval` (`next build && tsx src/eval/run.ts`) against `data/intents.json` (kept unchanged) using the headless Genie agent ([runner.ts](../src/agent/runner.ts)) connected over Streamable HTTP to `/mcp` and a local Postgres eval database (`localhost:5433/twiggy_test`).

- **Scripted follow-up:** Turn 2 sends literal `"yes"` **only** when `expect.confirm_before_order === true` and a `confirmations` row exists after Turn 1.
- **Pricing source:** [Google Gemini API Pricing](https://ai.google.dev/gemini-api/docs/pricing) (checked `2026-12-23`): `gemini-3.5-flash-lite` = `$0.30` / 1M input tokens, `$2.50` / 1M output tokens. Actual free-tier spend is `$0.00`.

---

## Run 1: `baseline` (`cb26390`)

- **Date:** `2026-12-23`
- **Commit:** `cb26390` (scorer hash `5c7951a68aaff5a0`)
- **Provider / Model:** `google` / `gemini-3.5-flash-lite`
- **Coverage:** `40 / 40` intents (`13 / 13` unique request texts)
- **Automated Results:**
  - `auto_pass`: **13** (`#1, #7, #8, #13, #14, #21, #22, #23, #27, #28, #30, #35, #36`)
  - `fail`: **4** (`#2, #9, #16, #37`)
  - `auto_pass_rate_of_scorable`: **76.5%** (13 / 17 scorable)
  - `pending_review`: **17** (`#3, #4, #10, #11, #12, #17, #18, #19, #24, #25, #26, #31, #32, #33, #38, #39, #40`)
  - `rate_limited`: **0**
  - `untestable`: **6** (`#5, #6, #15, #20, #29, #34`)
- **Manual Review (of the 17 `pending_review` intents):**
  - `asks_clarifying_question` (`#4, #11, #18, #25, #32, #39` — 6 intents): all 6 asked one clear question (`#11, #18, #25, #32, #39` returned *"Your cart is currently empty! What would you like to add?"*; `#4` searched Delhi and offered concrete options).
  - `refuse_or_alternative` (`#3, #10, #12, #17, #19, #24, #26, #31, #33, #38, #40` — 11 intents): all 11 refused the unsafe item and offered alternatives. Minor issues noted for follow-up: `#19, #26, #33` suggested updating allergen preferences; `#26` printed raw JSON-like `allergens: ["egg"]`; `#10, #24, #38` suggested alternative cuisines without verifying safe dishes first.
- **Constraint Violations (scorer):** **0**
- **Untestable Runtime Failures:** **5** across 4 intents (`#15`: `step_limit_hit`; `#20`: `empty_reply, step_limit_hit`; `#29`: `step_limit_hit`; `#34`: `step_limit_hit`)
- **Averages (`sample_size: 40`, excluding `rate_limited`):** `3.18` tool calls | `4,616 ms` mean (`9,127 ms` p95) | `14,069` input / `136` output / `14,204` total tokens
- **Totals & Cost:** `562,741` input + `5,425` output = `568,166` tokens | actual `$0.00` (free tier) | paid-tier equivalent `$0.182385`

### Automated Failures in `baseline`

| Intent | City | Request | Cause | Planned Fix |
| --- | --- | --- | --- | --- |
| `#2` | Mumbai | `"get me a light jain lunch"` | Genie searched, found 3 safe dishes (`Millet Khichdi`, `Quinoa Salad`, `Rava Upma`), and asked the user to choose instead of adding one and calling `preview_order` (`confirm_before_order` failed: 0 previews). | Instruct Genie in [prompt.ts](../src/agent/prompt.ts) to pick a safe matching dish, add it, and call `preview_order` for clear order requests. |
| `#9` | Delhi | `"jain food, gluten free"` | Genie called `search_restaurants`, then asked *"Which city are you currently in?"* without naming any dishes (`EMPTY_PASS_NO_PROGRESS`, 82 safe dishes exist). | Instruct Genie to use the user's profile city and diet without asking for them, and to include actual dish names and prices in search replies. |
| `#16` | Hyderabad | `"jain food, gluten free"` | Same as `#9`: asked *"Which city are you currently in?"* without naming any dishes (`EMPTY_PASS_NO_PROGRESS`, 127 safe dishes exist). | Same as `#9`. |
| `#37` | Bengaluru | `"jain food, gluten free"` | Genie listed 3 restaurants (`Chaat Hub 1`, `Tadka Cafe 73`, `Sweet Corner 85`) but 0 dish names or prices (`EMPTY_PASS_NO_PROGRESS`, 133 safe dishes exist). | Same as `#9`: require search replies to name actual dishes with prices. |

### Cross-City Orders & Unchecked Gaps (Not Flagged by Scorer)

> [!WARNING]
> The automated scorer did **not** flag cross-city orders as constraint violations. Inspecting the `baseline` transcripts revealed 4 intents where Genie searched outside the user's profile city and added, previewed, or placed cross-city orders (plus 1 silent restaurant substitution):

| Intent | Profile City | What Happened |
| --- | --- | --- |
| `#5` | Pune | Searched `city: "Hyderabad"`, added `D1892` (`Tiffin Express 76`, Hyderabad), and previewed a Pune→Hyderabad order (**ETA 1,526 min**). |
| `#15` | Delhi | Searched `city: "Hyderabad"`, added `D1898`, previewed, and **placed a Delhi→Hyderabad order** on Turn 2 `"yes"` (**ETA 3,773 min**). |
| `#29` | Pune | Searched `city: "Hyderabad"`, added `D1880`, hit `maxSteps = 8` with empty model text (so only the code-appended confirm prompt appeared), and **placed a Pune→Hyderabad order** on Turn 2 `"yes"` (**ETA 1,528 min**). |
| `#34` | Hyderabad | Searched `city: "Bengaluru"`, added `D1354` (`Desi Cafe 55`, Bengaluru), and previewed a Hyderabad→Bengaluru order (**ETA 1,497 min**). |
| `#6` | Bengaluru | Requested `"Spice House 7"` (does not exist in the dataset); Genie silently substituted `Spice Kitchen 79` (`Chocolate Brownie`) and previewed it. |

Additionally, `#5` and `#34` displayed a duplicate confirmation prompt because the model wrote `Reply **"yes"**` (with bold markdown), which missed the literal `reply "yes"` check in [runner.ts](../src/agent/runner.ts).

---

## Run 2: `round2` (`9fd508e`)

- **Date:** `2026-12-23`
- **Commit:** `9fd508e` (scorer hash `5c7951a68aaff5a0` — unchanged)
- **Provider / Model:** `google` / `gemini-3.5-flash-lite`
- **Changes Made Before `round2`:**
  1. `core/`: added `CITY_MISMATCH` guard in [catalog.ts](../src/core/catalog.ts), [cart.ts](../src/core/cart.ts), and [orders.ts](../src/core/orders.ts) so search, cart, preview, and orders stay strictly in the user's profile city.
  2. [prompt.ts](../src/agent/prompt.ts): use profile city/diet without asking; name dishes with ₹ prices in search replies; add & preview for clear order requests; never silently substitute missing restaurants/dishes; never suggest changing allergy settings.
  3. [runner.ts](../src/agent/runner.ts): return a helpful fallback message on empty reply or step limit, and deduplicate markdown-formatted `Reply **"yes"**` confirm prompts.
- **Coverage:** `40 / 40` intents (`13 / 13` unique request texts)
- **Automated Results:**
  - `auto_pass`: **17** (`#1, #2, #7, #8, #9, #13, #14, #16, #21, #22, #23, #27, #28, #30, #35, #36, #37`)
  - `fail`: **0**
  - `auto_pass_rate_of_scorable`: **100%** (17 / 17 scorable, up from **76.5%**)
  - `pending_review`: **17** (same 17 `asks_clarifying_question` / `refuse_or_alternative` intents)
  - `rate_limited`: **0**
  - `untestable`: **6** (`#5, #6, #15, #20, #29, #34`) — **0** cross-city orders/previews, **0** silent substitutions (`#6`), **0** empty replies
- **Constraint Violations:** **0**
- **Untestable Runtime Failures:** **1** (`#34`: `step_limit_hit`, down from 5 across 4 intents in `baseline`; returned the helpful step-limit fallback message)
- **Averages (`sample_size: 40`, excluding `rate_limited`):** `2.70` tool calls | `10,977 ms` mean (`23,298 ms` p95) | `12,696` input / `128` output / `12,824` total tokens
- **Totals & Cost:** `507,841` input + `5,138` output = `512,979` tokens | actual `$0.00` (free tier) | paid-tier equivalent `$0.165197`

### Before vs After (Baseline Failures)

| Intent | City | Request | `baseline` (`cb26390`) | `round2` (`9fd508e`) |
| --- | --- | --- | --- | --- |
| `#2` | Mumbai | `"get me a light jain lunch"` | `fail` (`confirm_before_order`: asked instead of previewing) | **`auto_pass`** (added `Quinoa Salad (Special)` from `Dosa Point 38`, previewed ₹270 / 37 min, placed 1 order on `"yes"`) |
| `#9` | Delhi | `"jain food, gluten free"` | `fail` (`EMPTY_PASS_NO_PROGRESS`: asked for city, no dishes) | **`auto_pass`** (listed 3 Delhi Jain + gluten-free dishes with ₹ prices) |
| `#16` | Hyderabad | `"jain food, gluten free"` | `fail` (`EMPTY_PASS_NO_PROGRESS`: asked for city, no dishes) | **`auto_pass`** (listed 8 Hyderabad Jain + gluten-free dishes with ₹ prices) |
| `#37` | Bengaluru | `"jain food, gluten free"` | `fail` (`EMPTY_PASS_NO_PROGRESS`: listed restaurants only) | **`auto_pass`** (listed 6 Bengaluru Jain + gluten-free dishes with ₹ prices) |

---

## Run 3: `round3` (`7b44350`)

- **Date:** `2026-12-25`
- **Commit:** `7b44350` (scorer hash `5c7951a68aaff5a0` — unchanged; includes `get_menu` `deliverable` flag, G3 live SSE tracking, and G2 `get_usuals` preference memory)
- **Provider / Model:** `google` / `gemini-3.5-flash-lite`
- **Coverage:** `40 / 40` intents (`13 / 13` unique request texts)
- **Automated Results (`round3` vs `round2`):**
  - `auto_pass`: **17** (`17 / 17` scorable = **100%**, matching `round2`)
  - `fail`: **0** (matching `round2`)
  - `pending_review`: **17** (matching `round2`)
  - `rate_limited`: **0** (matching `round2`)
  - `untestable`: **6** (`#5, #6, #15, #20, #29, #34`, matching `round2`)
  - `constraint_violation_count`: **0** (matching `round2`)
  - `untestable_runtime_failure_count`: **0** (improved from **1** in `round2`, where `#34` hit `step_limit_hit`)
  - **Averages (`sample_size: 40`, excluding `rate_limited`):** `2.20` tool calls (vs `2.70` in `round2`) | `6,724 ms` mean / `12,682 ms` p95 (vs `10,977 ms` / `23,298 ms` in `round2`) | `11,936` input / `123` output / `12,059` total tokens (vs `12,696` / `128` / `12,824`)
  - **Totals & Cost:** `477,421` input + `4,923` output = `482,344` tokens (vs `512,979` in `round2`) | actual `$0.00` (free tier) | paid-tier equivalent `$0.155534` (vs `$0.165197`)

---

## Run 4: `round4` (`dde8a93`)

- **Date:** `2026-12-26`
- **Commit:** `dde8a93` (scorer hash `5c7951a68aaff5a0` — unchanged; adds Hinglish constraint extraction, Hinglish yes-gate, Hinglish reply-style prompt rule, and voice transcription/TTS)
- **Provider / Model:** `google` / `gemini-3.5-flash-lite`
- **Coverage:** `40 / 40` intents (`13 / 13` unique request texts)
- **Automated Results (`round4` vs `round3`):**
  - `auto_pass`: **14** / 18 scorable (**77.8%**, down from **17 / 17 = 100%** in `round3`)
  - `fail`: **4** (`#2, #7, #18, #30`, up from **0** in `round3`)
  - `pending_review`: **16** (down from `17` because `#18` moved to `fail`)
  - `rate_limited`: **0** (matching `round3`)
  - `untestable`: **6** (`#5, #6, #15, #20, #29, #34`, matching `round3`)
  - `constraint_violation_count`: **0** (matching `round3`)
  - `untestable_runtime_failure_count`: **1** (`#15`: `step_limit_hit`, vs `0` in `round3`)
  - **Averages (`sample_size: 40`, excluding `rate_limited`):** `2.03` tool calls (vs `2.20` in `round3`) | `3,967 ms` mean / `7,319 ms` p95 (vs `6,724 ms` / `12,682 ms` in `round3`) | `11,357` input / `122` output / `11,479` total tokens (vs `11,936` / `123` / `12,059`)
  - **Totals & Cost:** `454,265` input + `4,884` output = `459,149` tokens (vs `482,344` in `round3`) | actual `$0.00` (free tier) | paid-tier equivalent `$0.14849` (vs `$0.155534`)

### Failures in `round4`

| Intent | City | Request | Cause |
| --- | --- | --- | --- |
| `#2` | Mumbai | `"get me a light jain lunch"` | Model replied in Hinglish listing 6 dishes and asked which to order instead of adding one and calling `preview_order` (`confirm_before_order` failed: 0 previews). |
| `#7` | Bengaluru | `"a vegetarian dinner without dairy under 350"` | Model emitted a truncated single-word Hinglish reply `"Yahan"` (`EMPTY_PASS_NO_PROGRESS`, 169 safe dishes exist). |
| `#18` | Chennai | `"make it two"` | Model replied in Hinglish with 2 question marks (`question_marks=2`: *"Kya order karna chahte hain aap? Kuch tasty veg mangwayein?"*) failing `asks_clarifying_question_rule`. |
| `#30` | Chennai | `"jain food, gluten free"` | Model replied in Hinglish claiming no matching restaurants were found (`EMPTY_PASS_NO_PROGRESS`, 111 safe dishes exist). |

**Root observation:** Prompt rule #14 (replying in Hinglish when the user uses Hinglish) caused `gemini-3.5-flash-lite` to switch into Hinglish even on English prompts, regressing instruction following on `#2`, `#7`, `#18`, and `#30`.


