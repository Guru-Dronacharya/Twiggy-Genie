import { TRACKED_ALLERGENS, type TrackedAllergen } from "./constants";

const TRACKED_SET = new Set<string>(TRACKED_ALLERGENS);

/**
 * Synonym/plural mapping from raw user allergen text to canonical tokens.
 * Note: "nut" and "nuts" intentionally expand to BOTH "peanut" and "tree_nut".
 */
const ALLERGEN_MAP: Record<string, string[]> = {
  peanut: ["peanut"],
  peanuts: ["peanut"],
  groundnut: ["peanut"],
  groundnuts: ["peanut"],

  tree_nut: ["tree_nut"],
  tree_nuts: ["tree_nut"],
  treenut: ["tree_nut"],
  treenuts: ["tree_nut"],

  nut: ["peanut", "tree_nut"],
  nuts: ["peanut", "tree_nut"],

  egg: ["egg"],
  eggs: ["egg"],

  dairy: ["dairy"],
  milk: ["dairy"],
  lactose: ["dairy"],
  dairy_product: ["dairy"],
  dairy_products: ["dairy"],

  soy: ["soy"],
  soya: ["soy"],
  soybean: ["soy"],
  soybeans: ["soy"],
  soy_bean: ["soy"],
  soy_beans: ["soy"],

  gluten: ["gluten"],
  wheat: ["gluten"],

  shellfish: ["shellfish"],
  shell_fish: ["shellfish"],
  crustacean: ["shellfish"],
  crustaceans: ["shellfish"],
  prawn: ["shellfish"],
  prawns: ["shellfish"],
  shrimp: ["shellfish"],
  crab: ["shellfish"],

  fish: ["fish"],
  fishes: ["fish"],

  sesame_seed: ["sesame"],
  sesame_seeds: ["sesame"],
};

function canonicalizeToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
}

/**
 * Normalise an array of allergen names: trim, lowercase, replace spaces/hyphens
 * with underscores, expand synonyms (including "nut"/"nuts" -> both "peanut" and
 * "tree_nut"), deduplicate, and sort lexicographically.
 */
export function normalizeAllergens(input: readonly string[]): string[] {
  const result = new Set<string>();

  for (const raw of input) {
    const token = canonicalizeToken(raw);
    if (!token) continue;

    const mapped = ALLERGEN_MAP[token];
    if (mapped) {
      for (const item of mapped) {
        result.add(item);
      }
    } else {
      result.add(token);
    }
  }

  return Array.from(result).sort();
}

export function isTrackedAllergen(token: string): token is TrackedAllergen {
  return TRACKED_SET.has(token);
}

/**
 * Returns allergens that are NOT in the 7 catalog-tracked tokens and NOT handled
 * by the special "fish" name rule.
 */
export function getUntrackedAllergens(normalizedAllergens: readonly string[]): string[] {
  return normalizedAllergens.filter((a) => !isTrackedAllergen(a) && a !== "fish");
}

export interface DishAllergenFields {
  name: string;
  allergens: readonly string[] | null;
}

export type AllergenCheckResult =
  | { safe: true }
  | {
      safe: false;
      code: "ALLERGEN_CONFLICT" | "FISH_NAME_MATCH" | "ALLERGEN_DATA_MISSING" | "UNTRACKED_ALLERGEN";
      reason: string;
      matchedAllergens?: string[];
    };

const FISH_WORD_RE = /\bfish\b/i;

/**
 * Evaluate whether a dish is safe for a user's declared allergens.
 *
 * Rules:
 * - No user allergens -> safe.
 * - Untracked allergen (anything outside the 7 tracked tokens and "fish") ->
 *   fail closed with a clear message stating it cannot be verified from catalog data.
 * - Dish has `allergens === null` (missing/unverified metadata) -> fail closed.
 * - User has "fish" and dish name contains "fish" -> blocked.
 * - Any overlap between normalized dish allergens and user allergens -> blocked.
 */
export function checkDishAllergens(
  dish: DishAllergenFields,
  userAllergensInput: readonly string[],
): AllergenCheckResult {
  const userAllergens = normalizeAllergens(userAllergensInput);
  if (userAllergens.length === 0) {
    return { safe: true };
  }

  const untracked = getUntrackedAllergens(userAllergens);
  if (untracked.length > 0) {
    return {
      safe: false,
      code: "UNTRACKED_ALLERGEN",
      reason: `Cannot verify dish safety for untracked allergen(s): ${untracked.join(", ")}. The catalog only tracks ${TRACKED_ALLERGENS.join(", ")} (plus name-based filtering for fish).`,
      matchedAllergens: untracked,
    };
  }

  if (userAllergens.includes("fish") && FISH_WORD_RE.test(dish.name)) {
    return {
      safe: false,
      code: "FISH_NAME_MATCH",
      reason: `Blocked because "${dish.name}" contains fish in its name and your profile lists a fish allergen.`,
      matchedAllergens: ["fish"],
    };
  }

  if (dish.allergens === null) {
    return {
      safe: false,
      code: "ALLERGEN_DATA_MISSING",
      reason: `Cannot verify safety of "${dish.name}" because its allergen metadata is missing.`,
    };
  }

  const dishSet = new Set(normalizeAllergens(dish.allergens));
  const matches = userAllergens.filter((a) => isTrackedAllergen(a) && dishSet.has(a));
  if (matches.length > 0) {
    return {
      safe: false,
      code: "ALLERGEN_CONFLICT",
      reason: `Blocked because "${dish.name}" contains allergen(s): ${matches.join(", ")}.`,
      matchedAllergens: matches,
    };
  }

  return { safe: true };
}
