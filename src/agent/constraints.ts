import { normalizeAllergens } from "@/core/allergens";
import type { Diet } from "@/core/constants";
import { strictestDiet, tightenMinPositive, unionAllergens } from "@/core/constraints";

export interface SpokenConstraints {
  diet?: Diet;
  allergens?: string[];
  max_total?: number;
  max_eta?: number;
}

export interface RaisedLimitRequest {
  kind: "max_total" | "max_eta";
  current_value: number;
  requested_value: number;
}

export interface ExtractedConstraintsResult {
  extracted: SpokenConstraints;
  raisedLimits: RaisedLimitRequest[];
}

const ALLERGEN_TOKEN_SOURCE =
  "(?:tree[\\s-]?nuts?|groundnuts?|peanuts?|nuts?|dairy|milk|lactose|gluten|wheat|soybeans?|soy[\\s-]?beans?|soya|soy|eggs?|shell[\\s-]?fish|crustaceans?|prawns?|shrimp|crab|fish|sesame(?:\\s+seeds?)?|mustard|sulfites?|celery)";

const ALLERGEN_LIST_SOURCE = `${ALLERGEN_TOKEN_SOURCE}(?:(?:\\s*,\\s*(?:and|or)\\s+|\\s*,\\s*|\\s+(?:and|or)\\s+)${ALLERGEN_TOKEN_SOURCE})*`;

const TRIGGER_LIST_RE = new RegExp(
  `\\b(?:no|without|allergic\\s+to|allergy\\s+to|avoid|free\\s+of)\\s+(${ALLERGEN_LIST_SOURCE})\\b`,
  "gi",
);

const SUFFIX_ALLERGY_RE = new RegExp(
  `\\b(${ALLERGEN_LIST_SOURCE})\\s+allerg(?:y|ies)\\b`,
  "gi",
);

const FREE_SUFFIX_RE = new RegExp(`\\b(${ALLERGEN_TOKEN_SOURCE})[\\s-]free\\b`, "gi");

const SINGLE_ALLERGEN_RE = new RegExp(`\\b${ALLERGEN_TOKEN_SOURCE}\\b`, "gi");

const NEGATION_PREFIX_RE = /\b(?:non|not|never|no\s+longer)(?:\s+a)?[\s-]+$/i;

function hasUnnegatedMatch(text: string, re: RegExp): boolean {
  const globalRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  let match: RegExpExecArray | null;
  while ((match = globalRe.exec(text)) !== null) {
    const before = text.slice(0, match.index);
    if (!NEGATION_PREFIX_RE.test(before)) {
      return true;
    }
  }
  return false;
}

function collectAllergensFromSpan(span: string, out: string[]): void {
  const re = new RegExp(SINGLE_ALLERGEN_RE.source, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(span)) !== null) {
    if (m[0]) out.push(m[0]);
  }
}

export function extractSpokenConstraints(
  userText: string,
  current: SpokenConstraints = {},
): ExtractedConstraintsResult {
  const text = userText.trim();
  const extracted: SpokenConstraints = {};
  const raisedLimits: RaisedLimitRequest[] = [];

  // 1. Diet extraction (ignoring negated forms like "non-vegetarian", "not vegetarian", "non-veg", "not jain")
  if (hasUnnegatedMatch(text, /\bjain\b/i)) {
    extracted.diet = "jain";
  } else if (hasUnnegatedMatch(text, /\b(?:vegetarian|veg)\b/i)) {
    extracted.diet = "veg";
  } else if (hasUnnegatedMatch(text, /\beggetarian\b/i)) {
    extracted.diet = "eggetarian";
  }

  // 2. Allergen extraction (handles lists like "no peanuts or soy", "allergic to peanuts and dairy",
  //    "<allergen(s)> allergy/allergies", and "<allergen>-free").
  const rawAllergens: string[] = [];
  for (const re of [TRIGGER_LIST_RE, SUFFIX_ALLERGY_RE, FREE_SUFFIX_RE]) {
    const scanner = new RegExp(re.source, "gi");
    let match: RegExpExecArray | null;
    while ((match = scanner.exec(text)) !== null) {
      if (match[1]) {
        collectAllergensFromSpan(match[1], rawAllergens);
      }
    }
  }
  if (rawAllergens.length > 0) {
    extracted.allergens = normalizeAllergens(rawAllergens);
  }

  // 3. ETA extraction FIRST so time phrases like "within 30 minutes" or "under 45 min"
  //    are never misread as budget/max_total limits.
  const etaRegexes = [
    /(?:in|within|under|below|at most|max(?:imum)?)\s*(\d{1,3})\s*(?:min(?:ute)?s?)\b/gi,
    /\b(\d{1,3})\s*(?:min(?:ute)?s?)\s+(?:is\s+)?(?:ok|okay|fine)\b/gi,
  ];
  let textForBudget = text;
  let pendingRaisedEta: RaisedLimitRequest | null = null;
  for (const etaRe of etaRegexes) {
    const etaMatch = etaRe.exec(text);
    if (etaMatch?.[1] && extracted.max_eta === undefined && !pendingRaisedEta) {
      const val = Number(etaMatch[1]);
      if (Number.isInteger(val) && val > 0) {
        if (current.max_eta !== undefined && val > current.max_eta) {
          pendingRaisedEta = {
            kind: "max_eta",
            current_value: current.max_eta,
            requested_value: val,
          };
        } else {
          extracted.max_eta = val;
        }
      }
    }
    textForBudget = textForBudget.replace(new RegExp(etaRe.source, "gi"), " ");
  }
  // Strip any remaining bare time expressions before scanning for budget amounts.
  textForBudget = textForBudget.replace(/\b\d{1,4}\s*(?:min(?:ute)?s?|hrs?|hours?|sec(?:ond)?s?)\b/gi, " ");

  // 4. Budget / max_total extraction (never matches time units).
  const budgetMatch =
    /(?:under|below|within|max(?:imum)?(?:\s+total|\s+budget)?|at most|up to|budget(?:\s+(?:is|to|of))?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})\b(?!\s*(?:min(?:ute)?s?|hrs?|hours?|sec(?:ond)?s?)\b)/i.exec(
      textForBudget,
    );
  if (budgetMatch?.[1]) {
    const val = Number(budgetMatch[1]);
    if (Number.isInteger(val) && val > 0) {
      if (current.max_total !== undefined && val > current.max_total) {
        raisedLimits.push({
          kind: "max_total",
          current_value: current.max_total,
          requested_value: val,
        });
      } else {
        extracted.max_total = val;
      }
    }
  }
  if (pendingRaisedEta) {
    raisedLimits.push(pendingRaisedEta);
  }

  return { extracted, raisedLimits };
}

/**
 * Merge spoken constraints, tightening ONLY (never loosening).
 */
export function mergeSpokenConstraints(
  ...sources: Array<SpokenConstraints | undefined | null>
): SpokenConstraints {
  const diets: Array<Diet | undefined> = [];
  const allergenLists: Array<readonly string[] | undefined> = [];
  const maxTotals: Array<number | undefined> = [];
  const maxEtas: Array<number | undefined> = [];

  for (const s of sources) {
    if (!s) continue;
    diets.push(s.diet);
    allergenLists.push(s.allergens);
    maxTotals.push(s.max_total);
    maxEtas.push(s.max_eta);
  }

  const hasDiet = diets.some((d) => d !== undefined);
  const diet = hasDiet ? strictestDiet(...diets) : undefined;
  const allergens = unionAllergens(...allergenLists);
  const max_total = tightenMinPositive(...maxTotals) ?? undefined;
  const max_eta = tightenMinPositive(...maxEtas) ?? undefined;

  const result: SpokenConstraints = {};
  if (diet !== undefined) result.diet = diet;
  if (allergens.length > 0) result.allergens = allergens;
  if (max_total !== undefined) result.max_total = max_total;
  if (max_eta !== undefined) result.max_eta = max_eta;
  return result;
}

export function applyConstraintsToToolArgs<T extends Record<string, unknown>>(
  args: T,
  sessionConstraints: SpokenConstraints,
): { mergedArgs: T; tighterSessionConstraints: SpokenConstraints } {
  const argConstraints: SpokenConstraints = {
    diet: typeof args.diet === "string" ? (args.diet as Diet) : undefined,
    allergens: Array.isArray(args.allergens)
      ? args.allergens.filter((x): x is string => typeof x === "string")
      : undefined,
    max_total:
      typeof args.max_total === "number" && args.max_total > 0 ? Math.floor(args.max_total) : undefined,
    max_eta:
      typeof args.max_eta === "number" && args.max_eta > 0 ? Math.floor(args.max_eta) : undefined,
  };

  const merged = mergeSpokenConstraints(sessionConstraints, argConstraints);
  const mergedArgs: Record<string, unknown> = { ...args };
  if (merged.diet !== undefined) mergedArgs.diet = merged.diet;
  if (merged.allergens && merged.allergens.length > 0) mergedArgs.allergens = merged.allergens;
  if (merged.max_total !== undefined) mergedArgs.max_total = merged.max_total;
  if (merged.max_eta !== undefined) mergedArgs.max_eta = merged.max_eta;

  return {
    mergedArgs: mergedArgs as T,
    tighterSessionConstraints: merged,
  };
}

export function buildRaiseLimitMessage(raisedLimits: RaisedLimitRequest[]): string {
  const parts = raisedLimits.map((r) =>
    r.kind === "max_total"
      ? `budget limit (currently ₹${r.current_value}, requested ₹${r.requested_value})`
      : `delivery time limit (currently ${r.current_value} min, requested ${r.requested_value} min)`,
  );
  return `Raising your ${parts.join(" and ")} requires clearing your cart first. Would you like me to clear your cart so we can start fresh with the new limit?`;
}
