export interface PendingConfirmationState {
  confirmation_id: string;
  cart_id: string;
  cart_version: number;
  shown_in_turn: number;
  restaurant_name: string;
  total_inr: number;
  eta_minutes: number;
  default_budget_inr: number | null;
  requires_high_value_confirm: boolean;
  requires_budget_confirm: boolean;
  expires_at: string;
  items: Array<{
    dish_id: string;
    name: string;
    quantity: number;
    unit_price_inr: number;
    line_total_inr: number;
  }>;
  delivery_address_text: string;
  warnings: string[];
}

export interface ConfirmAction {
  confirmation_id: string;
}

/**
 * Strict whole-message allow-list for verbal confirmation.
 * No keyword block-list: any extra words (like "yes, but make it two") fail to match.
 */
const YES_ALLOW_LIST = new Set([
  "yes",
  "yes please",
  "yeah",
  "yep",
  "sure",
  "ok",
  "okay",
  "confirm",
  "confirm order",
  "confirm the order",
  "go ahead",
  "place order",
  "place the order",
  "proceed",
  "do it",
  "haan",
  "ha",
  "haanji",
  "haan ji",
  "hanji",
  "haan order kar do",
  "order kar do",
  "haan kar do",
  "kar do",
  "confirm karo",
  "confirm kar do",
  "haan confirm karo",
  "theek hai",
  "haan theek hai",
  "हाँ",
  "हां",
  "हाँ ऑर्डर कर दो",
  "ऑर्डर कर दो",
  "कन्फर्म करो",
]);

export function normalizeAffirmationText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[.!]+$/g, "")
    .replace(/\s+/g, " ");
}

export function isWholeMessageYes(userText: string): boolean {
  const normalized = normalizeAffirmationText(userText);
  return YES_ALLOW_LIST.has(normalized);
}

/**
 * Determine whether this turn authorizes CODE (never the model) to call
 * `place_order` through `/mcp`.
 *
 * Rules:
 * - A pending confirmation must exist from the turn IMMEDIATELY before this turn
 *   (`pending.shown_in_turn === currentTurn - 1`), and must not be expired.
 * - Either the user clicked the Confirm button matching the exact confirmation_id,
 *   OR the ENTIRE user message matches the small allow-list.
 */
export function evaluateConfirmationTrigger(params: {
  pending: PendingConfirmationState | null;
  currentTurn: number;
  userText: string;
  confirmAction?: ConfirmAction | null;
  now?: Date;
}):
  | {
      approved: true;
      confirmation_id: string;
      confirm_high_value: boolean;
      confirm_over_budget: boolean;
    }
  | {
      approved: false;
      reason:
        | "NO_PENDING_CONFIRMATION"
        | "NOT_IMMEDIATE_NEXT_TURN"
        | "CONFIRMATION_EXPIRED"
        | "CONFIRMATION_ID_MISMATCH"
        | "NOT_CLEAR_YES";
    } {
  const { pending, currentTurn, userText, confirmAction } = params;
  const now = params.now ?? new Date();

  if (!pending) {
    return { approved: false, reason: "NO_PENDING_CONFIRMATION" };
  }

  if (new Date(pending.expires_at).getTime() <= now.getTime()) {
    return { approved: false, reason: "CONFIRMATION_EXPIRED" };
  }

  if (confirmAction) {
    if (confirmAction.confirmation_id !== pending.confirmation_id) {
      return { approved: false, reason: "CONFIRMATION_ID_MISMATCH" };
    }
    if (pending.shown_in_turn >= currentTurn) {
      return { approved: false, reason: "NOT_IMMEDIATE_NEXT_TURN" };
    }
    // Code sets acknowledgement flags based on the preview card shown to the user.
    return {
      approved: true,
      confirmation_id: pending.confirmation_id,
      confirm_high_value: pending.requires_high_value_confirm,
      confirm_over_budget: pending.requires_budget_confirm,
    };
  }

  // Verbal "yes" counts ONLY on the turn immediately after the preview.
  if (pending.shown_in_turn !== currentTurn - 1) {
    return { approved: false, reason: "NOT_IMMEDIATE_NEXT_TURN" };
  }

  if (!isWholeMessageYes(userText)) {
    return { approved: false, reason: "NOT_CLEAR_YES" };
  }

  return {
    approved: true,
    confirmation_id: pending.confirmation_id,
    confirm_high_value: pending.requires_high_value_confirm,
    confirm_over_budget: pending.requires_budget_confirm,
  };
}

export function buildPendingConfirmationFromPreview(
  preview: Record<string, unknown>,
  shownInTurn: number,
): PendingConfirmationState | null {
  if (
    typeof preview.confirmation_id !== "string" ||
    typeof preview.cart_id !== "string" ||
    typeof preview.cart_version !== "number" ||
    typeof preview.expires_at !== "string" ||
    typeof preview.total_inr !== "number"
  ) {
    return null;
  }

  const rawItems = Array.isArray(preview.items) ? preview.items : [];
  const items = rawItems
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
    .map((x) => ({
      dish_id: String(x.dish_id ?? ""),
      name: String(x.name ?? ""),
      quantity: Number(x.quantity ?? 0),
      unit_price_inr: Number(x.unit_price_inr ?? 0),
      line_total_inr: Number(x.line_total_inr ?? 0),
    }));

  const warnings = Array.isArray(preview.warnings)
    ? preview.warnings.filter((w): w is string => typeof w === "string")
    : [];

  return {
    confirmation_id: preview.confirmation_id,
    cart_id: preview.cart_id,
    cart_version: preview.cart_version,
    shown_in_turn: shownInTurn,
    restaurant_name: String(preview.restaurant_name ?? ""),
    total_inr: preview.total_inr,
    eta_minutes: Number(preview.eta_minutes ?? 0),
    default_budget_inr:
      typeof preview.default_budget_inr === "number" ? preview.default_budget_inr : null,
    requires_high_value_confirm: Boolean(preview.requires_high_value_confirm),
    requires_budget_confirm: Boolean(preview.requires_budget_confirm),
    expires_at: preview.expires_at,
    items,
    delivery_address_text: String(preview.delivery_address_text ?? ""),
    warnings,
  };
}
