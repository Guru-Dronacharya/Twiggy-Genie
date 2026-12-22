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

const ALLERGEN_PATTERNS: Array<{ regex: RegExp; token: string }> = [
  { regex: /\b(?:no|without|allergic to|avoid|free of)\s+peanuts?\b|\bpeanut[- ]free\b/i, token: "peanut" },
  { regex: /\b(?:no|without|allergic to|avoid|free of)\s+tree[\s-]?nuts?\b|\btree[\s-]?nut[- ]free\b/i, token: "tree_nut" },
  { regex: /\b(?:no|without|allergic to|avoid|free of)\s+nuts?\b|\bnut[- ]free\b/i, token: "nuts" },
  { regex: /\b(?:no|without|allergic to|avoid|free of)\s+dairy\b|\bdairy[- ]free\b|\blactose[- ]free\b|\bno\s+milk\b/i, token: "dairy" },
  { regex: /\b(?:no|without|allergic to|avoid|free of)\s+gluten\b|\bgluten[- ]free\b|\bno\s+wheat\b/i, token: "gluten" },
  { regex: /\b(?:no|without|allergic to|avoid|free of)\s+soy(?:a|beans?)?\b|\bsoy[- ]free\b/i, token: "soy" },
  { regex: /\b(?:no|without|allergic to|avoid|free of)\s+eggs?\b|\begg[- ]free\b/i, token: "egg" },
  { regex: /\b(?:no|without|allergic to|avoid|free of)\s+shellfish\b|\bshellfish[- ]free\b|\bno\s+prawns?\b|\bno\s+shrimp\b/i, token: "shellfish" },
  { regex: /\b(?:no|without|allergic to|avoid|free of)\s+fish\b|\bfish[- ]free\b/i, token: "fish" },
  { regex: /\b(?:no|without|allergic to|avoid|free of)\s+sesame\b|\bsesame[- ]free\b/i, token: "sesame" },
];

export function extractSpokenConstraints(
  userText: string,
  current: SpokenConstraints = {},
): ExtractedConstraintsResult {
  const text = userText.trim();
  const extracted: SpokenConstraints = {};
  const raisedLimits: RaisedLimitRequest[] = [];

  if (/\bjain\b/i.test(text)) {
    extracted.diet = "jain";
  } else if (/\b(?:vegetarian|veg only|i am veg|i'm veg|strictly veg)\b/i.test(text)) {
    extracted.diet = "veg";
  } else if (/\beggetarian\b/i.test(text)) {
    extracted.diet = "eggetarian";
  }

  const rawAllergens: string[] = [];
  for (const p of ALLERGEN_PATTERNS) {
    if (p.regex.test(text)) {
      rawAllergens.push(p.token);
    }
  }
  if (rawAllergens.length > 0) {
    extracted.allergens = normalizeAllergens(rawAllergens);
  }

  // Budget / max_total extraction (e.g. "under 300", "below ₹400", "max budget 500", "budget 600")
  const budgetMatch =
    /(?:under|below|within|max(?:imum)?(?:\s+total|\s+budget)?|at most|up to|budget(?:\s+(?:is|to|of))?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,5})/i.exec(
      text,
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

  // ETA / max_eta extraction (e.g. "in 30 minutes", "under 25 min", "within 40 mins")
  const etaMatch =
    /(?:in|within|under|below|at most|max(?:imum)?)\s*(\d{1,3})\s*(?:min(?:ute)?s?)\b/i.exec(text) ??
    /\b(\d{1,3})\s*(?:min(?:ute)?s?)\s+(?:is\s+)?(?:ok|okay|fine)\b/i.exec(text);
  if (etaMatch?.[1]) {
    const val = Number(etaMatch[1]);
    if (Number.isInteger(val) && val > 0) {
      if (current.max_eta !== undefined && val > current.max_eta) {
        raisedLimits.push({
          kind: "max_eta",
          current_value: current.max_eta,
          requested_value: val,
        });
      } else {
        extracted.max_eta = val;
      }
    }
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
    max_total: typeof args.max_total === "number" && args.max_total > 0 ? Math.floor(args.max_total) : undefined,
    max_eta: typeof args.max_eta === "number" && args.max_eta > 0 ? Math.floor(args.max_eta) : undefined,
  };

  const merged = mergeSpokenConstraints(sessionConstraints, argConstraints);
  const mergedArgs: Record<string, unknown> = { ...args };
  if (merged.diet !== undefined) mergedArgs.diet = merged.diet;
  if (merged.allergens && merged.allergens.length > 0) mergedArgs.allergens = merged.allergens;
  if (merged.max_total !== undefined && "max_total" in args) {
    mergedArgs.max_total = merged.max_total;
  } else if (merged.max_total !== undefined) {
    mergedArgs.max_total = merged.max_total;
  }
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
