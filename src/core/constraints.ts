import { normalizeAllergens } from "./allergens";
import type { Diet } from "./constants";

const DIET_RANK: Record<Diet, number> = {
  nonveg: 0,
  eggetarian: 1,
  veg: 2,
  jain: 3,
};

export interface EffectiveConstraints {
  diet: Diet;
  allergens: string[];
  max_total_inr: number | null;
  max_eta_minutes: number | null;
}

export interface PersistedCartConstraints {
  constraintDiet: Diet | null;
  constraintAllergens: string[];
  constraintMaxTotalInr: number | null;
  constraintMaxEtaMinutes: number | null;
}

export interface RequestConstraints {
  diet?: Diet | null;
  allergens?: readonly string[] | null;
  max_total?: number | null;
  max_eta?: number | null;
}

export function strictestDiet(...diets: Array<Diet | null | undefined>): Diet {
  let result: Diet = "nonveg";
  for (const d of diets) {
    if (!d) continue;
    if (DIET_RANK[d] > DIET_RANK[result]) {
      result = d;
    }
  }
  return result;
}

export function unionAllergens(...lists: Array<readonly string[] | null | undefined>): string[] {
  const combined: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      combined.push(item);
    }
  }
  return normalizeAllergens(combined);
}

export function tightenMinPositive(...values: Array<number | null | undefined>): number | null {
  let result: number | null = null;
  for (const v of values) {
    if (v === null || v === undefined) continue;
    if (result === null || v < result) {
      result = v;
    }
  }
  return result;
}

/**
 * Tighten persisted cart constraints with a new request.
 * Only tightening is allowed; loosening attempts are clamped and flagged.
 */
export function tightenCartConstraints(
  persisted: PersistedCartConstraints,
  request: RequestConstraints,
): { next: PersistedCartConstraints; clamped: boolean } {
  let clamped = false;

  const nextDiet: Diet | null =
    request.diet !== undefined && request.diet !== null
      ? (() => {
          if (!persisted.constraintDiet) return request.diet;
          const strict = strictestDiet(persisted.constraintDiet, request.diet);
          if (DIET_RANK[request.diet] < DIET_RANK[persisted.constraintDiet]) {
            clamped = true;
          }
          return strict;
        })()
      : persisted.constraintDiet;

  const nextAllergens = unionAllergens(persisted.constraintAllergens, request.allergens);

  if (
    request.max_total !== undefined &&
    request.max_total !== null &&
    persisted.constraintMaxTotalInr !== null &&
    request.max_total > persisted.constraintMaxTotalInr
  ) {
    clamped = true;
  }
  const nextMaxTotal = tightenMinPositive(persisted.constraintMaxTotalInr, request.max_total);

  if (
    request.max_eta !== undefined &&
    request.max_eta !== null &&
    persisted.constraintMaxEtaMinutes !== null &&
    request.max_eta > persisted.constraintMaxEtaMinutes
  ) {
    clamped = true;
  }
  const nextMaxEta = tightenMinPositive(persisted.constraintMaxEtaMinutes, request.max_eta);

  return {
    next: {
      constraintDiet: nextDiet,
      constraintAllergens: nextAllergens,
      constraintMaxTotalInr: nextMaxTotal,
      constraintMaxEtaMinutes: nextMaxEta,
    },
    clamped,
  };
}

/**
 * Combine current user profile constraints with optional persisted cart
 * constraints, snapshot constraints, and per-request constraints.
 */
export function resolveEffectiveConstraints(
  profile: { diet: Diet; allergens: readonly string[] },
  sources: {
    cart?: PersistedCartConstraints;
    snapshot?: {
      effective_diet?: Diet | null;
      effective_allergens?: readonly string[] | null;
      max_total_inr?: number | null;
      max_eta_minutes?: number | null;
    };
    request?: RequestConstraints;
  } = {},
): { effective: EffectiveConstraints; constraintsClamped: boolean } {
  const baseDiet = strictestDiet(
    profile.diet,
    sources.cart?.constraintDiet,
    sources.snapshot?.effective_diet,
  );
  const reqDiet = sources.request?.diet ?? undefined;
  let constraintsClamped = false;

  if (reqDiet !== undefined && DIET_RANK[reqDiet] < DIET_RANK[baseDiet]) {
    constraintsClamped = true;
  }

  const effectiveDiet = strictestDiet(baseDiet, reqDiet);

  const effectiveAllergens = unionAllergens(
    profile.allergens,
    sources.cart?.constraintAllergens,
    sources.snapshot?.effective_allergens,
    sources.request?.allergens,
  );

  const baseMaxTotal = tightenMinPositive(
    sources.cart?.constraintMaxTotalInr,
    sources.snapshot?.max_total_inr,
  );
  if (
    sources.request?.max_total !== undefined &&
    sources.request.max_total !== null &&
    baseMaxTotal !== null &&
    sources.request.max_total > baseMaxTotal
  ) {
    constraintsClamped = true;
  }
  const effectiveMaxTotal = tightenMinPositive(baseMaxTotal, sources.request?.max_total);

  const baseMaxEta = tightenMinPositive(
    sources.cart?.constraintMaxEtaMinutes,
    sources.snapshot?.max_eta_minutes,
  );
  if (
    sources.request?.max_eta !== undefined &&
    sources.request.max_eta !== null &&
    baseMaxEta !== null &&
    sources.request.max_eta > baseMaxEta
  ) {
    constraintsClamped = true;
  }
  const effectiveMaxEta = tightenMinPositive(baseMaxEta, sources.request?.max_eta);

  return {
    effective: {
      diet: effectiveDiet,
      allergens: effectiveAllergens,
      max_total_inr: effectiveMaxTotal,
      max_eta_minutes: effectiveMaxEta,
    },
    constraintsClamped,
  };
}
