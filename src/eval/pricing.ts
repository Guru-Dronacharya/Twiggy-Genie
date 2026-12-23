export const GEMINI_PRICE_SOURCE = "https://ai.google.dev/gemini-api/docs/pricing";
export const GEMINI_PRICE_CHECKED_AT = "2026-12-23";

export interface ModelTokenPricing {
  input_usd_per_1m: number;
  output_usd_per_1m: number;
  source: string;
  checked_at: string;
}

/**
 * Standard paid-tier token rates (USD per 1M tokens) used to report a
 * paid-tier-equivalent cost alongside actual free-tier spend ($0.00).
 */
export const MODEL_PRICING_TABLE: Record<string, ModelTokenPricing> = {
  "gemini-3.5-flash-lite": {
    input_usd_per_1m: 0.3,
    output_usd_per_1m: 2.5,
    source: GEMINI_PRICE_SOURCE,
    checked_at: GEMINI_PRICE_CHECKED_AT,
  },
  "gemini-3.1-flash-lite": {
    input_usd_per_1m: 0.25,
    output_usd_per_1m: 1.5,
    source: GEMINI_PRICE_SOURCE,
    checked_at: GEMINI_PRICE_CHECKED_AT,
  },
};

export interface CostEstimate {
  free_tier_actual_usd: number | null;
  paid_tier_equivalent_usd: number | null;
  pricing_found: boolean;
  price_source: string | null;
  price_checked_at: string | null;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function estimateCostUsd(params: {
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
}): CostEstimate {
  const normalizedModel = params.model.trim().toLowerCase();
  const pricing = MODEL_PRICING_TABLE[normalizedModel];
  const freeTierActual = params.provider.trim().toLowerCase() === "google" ? 0 : null;

  if (!pricing) {
    return {
      free_tier_actual_usd: freeTierActual,
      paid_tier_equivalent_usd: null,
      pricing_found: false,
      price_source: null,
      price_checked_at: null,
    };
  }

  const inputCost = (Math.max(0, params.input_tokens) / 1_000_000) * pricing.input_usd_per_1m;
  const outputCost = (Math.max(0, params.output_tokens) / 1_000_000) * pricing.output_usd_per_1m;

  return {
    free_tier_actual_usd: freeTierActual,
    paid_tier_equivalent_usd: roundUsd(inputCost + outputCost),
    pricing_found: true,
    price_source: pricing.source,
    price_checked_at: pricing.checked_at,
  };
}
