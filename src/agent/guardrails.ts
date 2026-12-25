import type { ToolSet } from "ai";
import {
  buildPendingConfirmationFromPreview,
  type PendingConfirmationState,
} from "./confirmationGate";
import { applyConstraintsToToolArgs, type SpokenConstraints } from "./constraints";

export const CONSTRAINT_ACCEPTING_TOOLS = new Set([
  "search_restaurants",
  "get_menu",
  "get_usuals",
  "add_to_cart",
  "update_cart_item",
  "preview_order",
]);

export const CART_MUTATING_TOOLS = new Set([
  "add_to_cart",
  "update_cart_item",
  "clear_cart",
]);

export interface ToolCallTraceEntry {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  duration_ms: number;
  error_code?: string;
  summary?: string;
}

/**
 * Extract structured JSON data from an MCP tool result (either
 * `structuredContent` directly or JSON parsed from the first text content block).
 */
export function extractMcpResultData(raw: unknown): {
  isError: boolean;
  data: Record<string, unknown> | null;
  rawText: string;
} {
  if (!raw || typeof raw !== "object") {
    return { isError: false, data: null, rawText: String(raw ?? "") };
  }
  const obj = raw as {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type?: string; text?: string }>;
  };

  const isError = Boolean(obj.isError);
  const firstText = Array.isArray(obj.content)
    ? obj.content.find((b) => b?.type === "text" && typeof b.text === "string")?.text ?? ""
    : "";

  if (!isError && obj.structuredContent && typeof obj.structuredContent === "object") {
    return { isError: false, data: obj.structuredContent, rawText: firstText };
  }

  if (firstText) {
    try {
      const parsed = JSON.parse(firstText) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { isError, data: parsed as Record<string, unknown>, rawText: firstText };
      }
    } catch {
      // Plain text error/message from SDK validation
    }
    return { isError, data: null, rawText: firstText };
  }

  return { isError, data: obj as Record<string, unknown>, rawText: "" };
}

/**
 * Compact verbose MCP tool results before feeding them back to the LLM to stay
 * within free-tier token budgets while keeping IDs, prices, totals, ETAs, and errors intact.
 */
export function compactToolResultForModel(
  toolName: string,
  parsed: { isError: boolean; data: Record<string, unknown> | null; rawText: string },
): unknown {
  if (parsed.isError) {
    if (parsed.data) {
      return {
        error: true,
        code: parsed.data.code ?? "TOOL_ERROR",
        message: parsed.data.message ?? parsed.rawText,
        ...(parsed.data.details ? { details: parsed.data.details } : {}),
      };
    }
    return { error: true, code: "TOOL_ERROR", message: parsed.rawText || "Tool call failed." };
  }

  const d = parsed.data;
  if (!d) return parsed.rawText;

  if (toolName === "search_restaurants" && Array.isArray(d.restaurants)) {
    const rests = d.restaurants.slice(0, 6).map((r: Record<string, unknown>) => ({
      id: r.id,
      name: r.name,
      cuisine: r.cuisine,
      rating: r.rating,
      is_open: r.is_open,
      min_eta_minutes: r.min_eta_minutes,
      sample_dishes: Array.isArray(r.sample_dishes)
        ? r.sample_dishes.slice(0, 3).map((sd: Record<string, unknown>) => ({
            id: sd.id,
            name: sd.name,
            price: sd.price,
            spice_level: sd.spice_level,
            eta_minutes: sd.eta_minutes,
            veg_type: sd.veg_type,
            jain_friendly: sd.jain_friendly,
            allergens: sd.allergens,
          }))
        : [],
    }));
    return {
      total: d.total,
      restaurants: rests,
      effective_constraints: d.effective_constraints,
      constraints_clamped: d.constraints_clamped,
      ...(Array.isArray(d.warnings) && d.warnings.length > 0 ? { warnings: d.warnings } : {}),
    };
  }

  if (toolName === "get_menu" && Array.isArray(d.dishes)) {
    const rest = (d.restaurant ?? {}) as Record<string, unknown>;
    return {
      deliverable: d.deliverable ?? rest.deliverable,
      restaurant: {
        id: rest.id,
        name: rest.name,
        city: rest.city,
        cuisine: rest.cuisine,
        is_open: rest.is_open,
        deliverable: rest.deliverable ?? d.deliverable,
        travel_minutes: rest.travel_minutes,
      },
      dish_count: d.dishes.length,
      dishes: d.dishes.map((dish: Record<string, unknown>) => ({
        id: dish.id,
        name: dish.name,
        price: dish.price,
        veg_type: dish.veg_type,
        jain_friendly: dish.jain_friendly,
        spice_level: dish.spice_level,
        allergens: dish.allergens,
        eta_minutes: dish.eta_minutes,
        rating: dish.rating,
      })),
      effective_constraints: d.effective_constraints,
      ...(Array.isArray(d.warnings) && d.warnings.length > 0 ? { warnings: d.warnings } : {}),
    };
  }

  if (toolName === "get_usuals" && Array.isArray(d.usuals)) {
    return {
      has_history: d.has_history,
      usuals: (d.usuals as Array<Record<string, unknown>>).map((u) => ({
        dish_id: u.dish_id,
        dish_name: u.dish_name,
        restaurant_id: u.restaurant_id,
        restaurant_name: u.restaurant_name,
        current_price_inr: u.current_price_inr,
        eta_minutes: u.eta_minutes,
        order_count: u.order_count,
        last_quantity: u.last_quantity,
      })),
      filtered_out_count: d.filtered_out_count,
      effective_constraints: d.effective_constraints,
      ...(Array.isArray(d.warnings) && d.warnings.length > 0 ? { warnings: d.warnings } : {}),
    };
  }

  if (toolName === "preview_order") {
    return {
      confirmation_id: d.confirmation_id,
      restaurant_name: d.restaurant_name,
      items: d.items,
      total_inr: d.total_inr,
      eta_minutes: d.eta_minutes,
      delivery_address_text: d.delivery_address_text,
      requires_high_value_confirm: d.requires_high_value_confirm,
      requires_budget_confirm: d.requires_budget_confirm,
      warnings: d.warnings,
      effective_constraints: d.effective_constraints,
    };
  }

  return d;
}

export interface WrappedMcpState {
  spokenConstraints: SpokenConstraints;
  pendingConfirmation: PendingConfirmationState | null;
  constraintsDirty: boolean;
  pendingDirty: boolean;
  toolTrace: ToolCallTraceEntry[];
  previewShownThisTurn: PendingConfirmationState | null;
}

/**
 * Strip `place_order` so the LLM NEVER sees or calls it, and wrap the remaining
 * 9 MCP tools with spoken-constraint injection, confirmation invalidation,
 * compact results, and tool telemetry.
 */
export interface RawToolResultEvent {
  name: string;
  args: Record<string, unknown>;
  isError: boolean;
  data: Record<string, unknown> | null;
  rawText: string;
}

export function buildGuardedModelTools(
  rawTools: ToolSet,
  currentTurn: number,
  initialConstraints: SpokenConstraints,
  initialPending: PendingConfirmationState | null,
  onToolResult?: (event: RawToolResultEvent) => void,
): { tools: ToolSet; state: WrappedMcpState } {
  const state: WrappedMcpState = {
    spokenConstraints: { ...initialConstraints },
    pendingConfirmation: initialPending,
    constraintsDirty: false,
    pendingDirty: false,
    toolTrace: [],
    previewShownThisTurn: null,
  };

  const tools: ToolSet = {};

  for (const [name, toolDef] of Object.entries(rawTools)) {
    // Hard security boundary: place_order is NEVER exposed to the model.
    if (name === "place_order") {
      continue;
    }

    const originalExecute = toolDef.execute;
    if (!originalExecute) {
      tools[name] = toolDef;
      continue;
    }

    tools[name] = {
      ...toolDef,
      execute: async (rawArgs: Record<string, unknown>, options: unknown) => {
        const started = Date.now();
        let effectiveArgs: Record<string, unknown> =
          rawArgs && typeof rawArgs === "object" ? { ...rawArgs } : {};

        if (CONSTRAINT_ACCEPTING_TOOLS.has(name)) {
          const applied = applyConstraintsToToolArgs(effectiveArgs, state.spokenConstraints);
          effectiveArgs = applied.mergedArgs;
          // Persist any stricter constraint the model supplied.
          if (JSON.stringify(applied.tighterSessionConstraints) !== JSON.stringify(state.spokenConstraints)) {
            state.spokenConstraints = applied.tighterSessionConstraints;
            state.constraintsDirty = true;
          }
        }

        try {
          const rawResult = await (
            originalExecute as (args: Record<string, unknown>, opts: unknown) => Promise<unknown>
          )(effectiveArgs, options);
          const parsed = extractMcpResultData(rawResult);
          const duration = Date.now() - started;

          if (!parsed.isError) {
            if (CART_MUTATING_TOOLS.has(name)) {
              state.pendingConfirmation = null;
              state.pendingDirty = true;
              state.previewShownThisTurn = null;
            }
            if (name === "clear_cart") {
              state.spokenConstraints = {};
              state.constraintsDirty = true;
            }
            if (name === "preview_order" && parsed.data) {
              const pending = buildPendingConfirmationFromPreview(parsed.data, currentTurn);
              if (pending) {
                state.pendingConfirmation = pending;
                state.pendingDirty = true;
                state.previewShownThisTurn = pending;
              }
            }
          }

          state.toolTrace.push({
            name,
            args: effectiveArgs,
            ok: !parsed.isError,
            duration_ms: duration,
            ...(parsed.isError
              ? { error_code: String(parsed.data?.code ?? "TOOL_ERROR") }
              : {}),
          });

          onToolResult?.({
            name,
            args: effectiveArgs,
            isError: parsed.isError,
            data: parsed.data,
            rawText: parsed.rawText,
          });

          return compactToolResultForModel(name, parsed);
        } catch (err) {
          const duration = Date.now() - started;
          const message = err instanceof Error ? err.message : "Tool call failed.";
          state.toolTrace.push({
            name,
            args: effectiveArgs,
            ok: false,
            duration_ms: duration,
            error_code: "TOOL_EXCEPTION",
            summary: message,
          });
          return { error: true, code: "TOOL_EXCEPTION", message };
        }
      },
    };
  }

  return { tools, state };
}
