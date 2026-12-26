import {
  stepCountIs,
  streamText,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from "ai";
import { getAgentConfig } from "./config";
import {
  evaluateConfirmationTrigger,
  type ConfirmAction,
  type PendingConfirmationState,
} from "./confirmationGate";
import {
  buildRaiseLimitMessage,
  extractSpokenConstraints,
  mergeSpokenConstraints,
  type SpokenConstraints,
} from "./constraints";
import {
  buildGuardedModelTools,
  extractMcpResultData,
  type RawToolResultEvent,
  type ToolCallTraceEntry,
} from "./guardrails";
import { connectTwiggyMcp } from "./mcpClient";
import { buildSystemPrompt } from "./prompt";
import { createLanguageModel, getRetryAfterMs, isRateLimitError, sleep } from "./provider";
import type { AgentSessionDTO } from "./session";

export interface TurnTelemetry {
  provider: string;
  model: string;
  turn_index: number;
  mode: "model" | "direct_place_order" | "raise_limit_prompt";
  steps: number;
  tool_calls: number;
  tool_errors: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  latency_ms: number;
  rate_limited: boolean;
  tool_trace: ToolCallTraceEntry[];
}

export interface GenieTurnResult {
  mode: TurnTelemetry["mode"];
  textStream: AsyncIterable<string>;
  getFinalText: () => Promise<string>;
  getTelemetry: () => Promise<TurnTelemetry>;
  getSessionPatch: () => Promise<{
    turnIndex: number;
    spokenConstraints: SpokenConstraints;
    pendingConfirmation: PendingConfirmationState | null;
  }>;
  getPlacedOrder: () => Promise<Record<string, unknown> | null>;
}

export interface RunGenieTurnParams {
  userToken: string;
  mcpUrl: string;
  session: AgentSessionDTO;
  messages: ModelMessage[];
  userText: string;
  confirmAction?: ConfirmAction | null;
  /** Optional model override (used by mock-model tests). */
  model?: LanguageModel;
  providerLabel?: string;
  modelLabel?: string;
  maxSteps?: number;
  maxRetries?: number;
  maxHistoryMessages?: number;
  now?: Date;
  onLog?: (telemetry: TurnTelemetry) => void;
  onToolResult?: (event: RawToolResultEvent) => void;
}

function compactHistory(messages: ModelMessage[], maxMessages: number): ModelMessage[] {
  if (messages.length <= maxMessages) return messages;
  const sliced = messages.slice(-maxMessages);
  // Ensure we don't begin mid-tool-result if possible.
  const firstUserIdx = sliced.findIndex((m) => m.role === "user");
  return firstUserIdx > 0 ? sliced.slice(firstUserIdx) : sliced;
}

async function* singleChunkStream(text: string): AsyncIterable<string> {
  yield text;
}

function defaultLog(telemetry: TurnTelemetry): void {
  console.info(JSON.stringify({ event: "genie_turn", ...telemetry }));
}

function formatPlacedOrderSummary(order: Record<string, unknown>): string {
  const id = String(order.id ?? "");
  const rest = String(order.restaurant_name ?? "");
  const total = Number(order.total_inr ?? 0);
  const eta = Number(order.eta_minutes ?? 0);
  const status = String(order.status ?? "PLACED");
  return `Order confirmed! Placed at **${rest}** for **₹${total}** (ETA **${eta} min**, status: **${status}**). Order ID: \`${id}\`.`;
}

/**
 * Headless Genie turn runner (shared by POST /api/chat and Phase 5 evals).
 *
 * - Connects strictly to `mcpUrl` (from MCP_URL env var) with `userToken`.
 * - NEVER exposes `place_order` to the model.
 * - Executes `place_order` directly in code ONLY when a pending preview exists
 *   from the immediately preceding turn AND the user gave a whole-message "yes"
 *   or clicked the Confirm button.
 */
export const PREVIEW_CONFIRM_PROMPT =
  'Please reply "yes" or press Confirm to place your order.';

const UUID_GLOBAL_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const CONFIRMATION_ID_LINE_RE =
  /^[^\n]*(?:\*{0,2}confirmation[\s_-]*id\*{0,2})\s*:?\s*`?\[?removed\]?`?\s*\.?\s*$/gim;

/**
 * Strip raw confirmation UUIDs from a single text buffer (including while streaming
 * via a rolling tail). Does NOT rewrite other wording.
 */
export function stripConfirmationIds(text: string, knownIds: readonly string[] = []): string {
  let out = text;
  for (const id of knownIds) {
    if (id) {
      out = out.split(id).join("");
    }
  }
  out = out.replace(UUID_GLOBAL_RE, "");
  out = out.replace(/`\s*`/g, "");
  // Remove empty "Confirmation ID: " bullet/lines left behind after stripping.
  out = out.replace(/^[ \t]*[-*]?[ \t]*\*{0,2}confirmation[\s_-]*id\*{0,2}\s*:?\s*`?\s*`?\s*\.?[ \t]*\n?/gim, "");
  out = out.replace(CONFIRMATION_ID_LINE_RE, "");
  return out;
}

/**
 * Streaming filter that buffers enough trailing characters (40) to catch a
 * 36-char UUID even when split across multiple stream chunks.
 */
export async function* filterStreamingConfirmationIds(
  source: AsyncIterable<string>,
  getKnownIds: () => readonly string[] = () => [],
): AsyncIterable<string> {
  const TAIL_SIZE = 64;
  let pending = "";
  for await (const chunk of source) {
    pending += chunk;
    if (pending.length > TAIL_SIZE) {
      const cleaned = stripConfirmationIds(pending, getKnownIds());
      if (cleaned.length > TAIL_SIZE) {
        const emitLen = cleaned.length - TAIL_SIZE;
        yield cleaned.slice(0, emitLen);
        pending = cleaned.slice(emitLen);
      } else {
        pending = cleaned;
      }
    }
  }
  if (pending.length > 0) {
    const cleaned = stripConfirmationIds(pending, getKnownIds());
    if (cleaned.length > 0) {
      yield cleaned;
    }
  }
}

const CONFIRM_PROMPT_PRESENT_RE =
  /(?:reply\s+\*{0,2}["'`]?yes["'`]?\*{0,2}|press\s+\*{0,2}confirm\*{0,2})/i;

export function hasConfirmPrompt(text: string): boolean {
  return CONFIRM_PROMPT_PRESENT_RE.test(text);
}

export async function runGenieTurn(params: RunGenieTurnParams): Promise<GenieTurnResult> {
  const startedAt = Date.now();
  const currentTurn = params.session.turn_index + 1;
  const maxHistory = params.maxHistoryMessages ?? 10;
  const maxSteps = params.maxSteps ?? 8;
  const maxRetries = params.maxRetries ?? 2;
  const log = params.onLog ?? defaultLog;
  const now = params.now ?? new Date();

  // 1. Check if code itself should execute `place_order` (never the LLM).
  const gateDecision = evaluateConfirmationTrigger({
    pending: params.session.pending_confirmation,
    currentTurn,
    userText: params.userText,
    confirmAction: params.confirmAction,
    now,
  });

  if (gateDecision.approved) {
    const mcp = await connectTwiggyMcp({ mcpUrl: params.mcpUrl, userToken: params.userToken });
    try {
      const placeTool = (mcp.tools as ToolSet).place_order;
      if (!placeTool?.execute) {
        throw new Error("MCP server did not expose place_order tool.");
      }

      const placeArgs: Record<string, unknown> = {
        confirmation_id: gateDecision.confirmation_id,
        ...(gateDecision.confirm_high_value ? { confirm_high_value: true } : {}),
        ...(gateDecision.confirm_over_budget ? { confirm_over_budget: true } : {}),
        ...(params.session.spoken_constraints.diet
          ? { diet: params.session.spoken_constraints.diet }
          : {}),
        ...(params.session.spoken_constraints.allergens?.length
          ? { allergens: params.session.spoken_constraints.allergens }
          : {}),
        ...(params.session.spoken_constraints.max_total !== undefined
          ? { max_total: params.session.spoken_constraints.max_total }
          : {}),
        ...(params.session.spoken_constraints.max_eta !== undefined
          ? { max_eta: params.session.spoken_constraints.max_eta }
          : {}),
      };

      const callStarted = Date.now();
      const rawRes = await (
        placeTool.execute as (args: Record<string, unknown>, opts: unknown) => Promise<unknown>
      )(placeArgs, { toolCallId: `code-place-${currentTurn}`, messages: [] });
      const parsed = extractMcpResultData(rawRes);
      params.onToolResult?.({
        name: "place_order",
        args: placeArgs,
        isError: parsed.isError,
        data: parsed.data,
        rawText: parsed.rawText,
      });
      const trace: ToolCallTraceEntry = {
        name: "place_order",
        args: placeArgs,
        ok: !parsed.isError,
        duration_ms: Date.now() - callStarted,
        ...(parsed.isError ? { error_code: String(parsed.data?.code ?? "PLACE_ORDER_FAILED") } : {}),
      };

      const placedOrder = !parsed.isError && parsed.data ? parsed.data : null;
      const text = placedOrder
        ? formatPlacedOrderSummary(placedOrder)
        : `Could not place the order: ${String(parsed.data?.message ?? (parsed.rawText || "Confirmation is no longer valid."))} Please preview your cart again if you'd like to proceed.`;

      // Clear pending confirmation either way; reset spoken constraints on successful order.
      const nextPatch = {
        turnIndex: currentTurn,
        spokenConstraints: placedOrder ? {} : params.session.spoken_constraints,
        pendingConfirmation: null,
      };

      const telemetry: TurnTelemetry = {
        provider: "code",
        model: "code-place-order",
        turn_index: currentTurn,
        mode: "direct_place_order",
        steps: 0,
        tool_calls: 1,
        tool_errors: parsed.isError ? 1 : 0,
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        latency_ms: Date.now() - startedAt,
        rate_limited: false,
        tool_trace: [trace],
      };
      log(telemetry);

      return {
        mode: "direct_place_order",
        textStream: singleChunkStream(text),
        getFinalText: async () => text,
        getTelemetry: async () => telemetry,
        getSessionPatch: async () => nextPatch,
        getPlacedOrder: async () => placedOrder,
      };
    } finally {
      await mcp.close();
    }
  }

  // 2. Not an approved confirmation turn -> pending confirmation expires immediately.
  const basePending: PendingConfirmationState | null = null;

  // 3. Extract spoken constraints from this message; block raising active budget/ETA limits.
  const { extracted, raisedLimits } = extractSpokenConstraints(
    params.userText,
    params.session.spoken_constraints,
  );

  if (raisedLimits.length > 0) {
    const text = buildRaiseLimitMessage(raisedLimits);
    const nextPatch = {
      turnIndex: currentTurn,
      spokenConstraints: params.session.spoken_constraints,
      pendingConfirmation: basePending,
    };
    const telemetry: TurnTelemetry = {
      provider: "code",
      model: "constraint-guard",
      turn_index: currentTurn,
      mode: "raise_limit_prompt",
      steps: 0,
      tool_calls: 0,
      tool_errors: 0,
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      latency_ms: Date.now() - startedAt,
      rate_limited: false,
      tool_trace: [],
    };
    log(telemetry);

    return {
      mode: "raise_limit_prompt",
      textStream: singleChunkStream(text),
      getFinalText: async () => text,
      getTelemetry: async () => telemetry,
      getSessionPatch: async () => nextPatch,
      getPlacedOrder: async () => null,
    };
  }

  const mergedInitialConstraints = mergeSpokenConstraints(
    params.session.spoken_constraints,
    extracted,
  );

  // 4. Connect to /mcp and build guarded tools WITHOUT `place_order`.
  const mcp = await connectTwiggyMcp({ mcpUrl: params.mcpUrl, userToken: params.userToken });
  const { tools, state } = buildGuardedModelTools(
    mcp.tools,
    currentTurn,
    mergedInitialConstraints,
    basePending,
    params.onToolResult,
  );

  let resolvedModel: LanguageModel;
  let providerLabel: string;
  let modelLabel: string;

  if (params.model) {
    resolvedModel = params.model;
    providerLabel = params.providerLabel ?? "mock";
    modelLabel = params.modelLabel ?? "mock";
  } else {
    const created = createLanguageModel();
    resolvedModel = created.model;
    providerLabel = created.provider;
    modelLabel = created.modelId;
  }

  const trimmedMessages = compactHistory(params.messages, maxHistory);
  let rateLimited = false;
  let streamError: unknown = null;

  const startStream = async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return streamText({
          model: resolvedModel,
          system: buildSystemPrompt(params.userText),
          messages: trimmedMessages,
          tools,
          stopWhen: stepCountIs(maxSteps),
          maxRetries,
          onError: ({ error }) => {
            streamError = error;
            if (isRateLimitError(error)) {
              rateLimited = true;
            }
          },
        });
      } catch (err) {
        lastError = err;
        if (isRateLimitError(err) && attempt < maxRetries) {
          rateLimited = true;
          const delay = getRetryAfterMs(err) ?? 500 * Math.pow(3, attempt);
          await sleep(delay);
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  };

  let streamResult: Awaited<ReturnType<typeof startStream>>;
  try {
    streamResult = await startStream();
  } catch (err) {
    await mcp.close();
    if (isRateLimitError(err)) {
      const text =
        "Genie is temporarily rate-limited on the free LLM tier. Please wait a few seconds and try again.";
      const telemetry: TurnTelemetry = {
        provider: providerLabel,
        model: modelLabel,
        turn_index: currentTurn,
        mode: "model",
        steps: 0,
        tool_calls: 0,
        tool_errors: 0,
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        latency_ms: Date.now() - startedAt,
        rate_limited: true,
        tool_trace: [],
      };
      log(telemetry);
      return {
        mode: "model",
        textStream: singleChunkStream(text),
        getFinalText: async () => text,
        getTelemetry: async () => telemetry,
        getSessionPatch: async () => ({
          turnIndex: currentTurn,
          spokenConstraints: mergedInitialConstraints,
          pendingConfirmation: null,
        }),
        getPlacedOrder: async () => null,
      };
    }
    throw err;
  }

  let closed = false;
  const ensureClosed = async () => {
    if (!closed) {
      closed = true;
      await mcp.close().catch(() => {});
    }
  };

  let finalTextCache: string | null = null;
  let telemetryCache: TurnTelemetry | null = null;
  let bufferedText = "";
  let streamConsumed = false;

  async function* wrappedTextStream(): AsyncIterable<string> {
    try {
      const knownIds = () =>
        state.pendingConfirmation?.confirmation_id
          ? [state.pendingConfirmation.confirmation_id]
          : [];
      for await (const chunk of filterStreamingConfirmationIds(streamResult.textStream, knownIds)) {
        bufferedText += chunk;
        yield chunk;
      }
      if (rateLimited && bufferedText.trim().length === 0) {
        const msg =
          "Genie hit the free LLM tier rate limit. Please wait a few seconds and try again.";
        bufferedText += msg;
        yield msg;
      } else if (!rateLimited && bufferedText.trim().length === 0) {
        let hitStepLimit = false;
        try {
          const steps = await streamResult.steps;
          hitStepLimit = steps.length >= maxSteps;
        } catch {
          hitStepLimit = state.toolTrace.length >= maxSteps;
        }
        const fallbackMsg =
          state.previewShownThisTurn !== null
            ? "Your order preview is ready."
            : hitStepLimit
              ? "I couldn't finish searching within the step limit. Please try narrowing your request (for example, by cuisine, dish name, or budget)."
              : "I couldn't generate a complete response just now. Please try rephrasing or narrowing your request.";
        bufferedText += fallbackMsg;
        yield fallbackMsg;
      }
      // After a preview, append the standard confirm prompt from code (not regex-rewriting other wording).
      if (state.previewShownThisTurn !== null && !rateLimited) {
        if (!hasConfirmPrompt(bufferedText)) {
          const suffix =
            bufferedText.trim().length > 0
              ? `\n\n${PREVIEW_CONFIRM_PROMPT}`
              : PREVIEW_CONFIRM_PROMPT;
          bufferedText += suffix;
          yield suffix;
        }
      }
      streamConsumed = true;
    } catch (err) {
      streamError = err;
      if (isRateLimitError(err)) {
        rateLimited = true;
        const msg =
          "Genie hit the free LLM tier rate limit. Please wait a few seconds and try again.";
        bufferedText += msg;
        yield msg;
        streamConsumed = true;
      } else {
        throw err;
      }
    } finally {
      await ensureClosed();
    }
  }

  const computeFinal = async () => {
    if (!streamConsumed) {
      for await (const _ of wrappedTextStream()) {
        // drain
      }
    }
    if (finalTextCache !== null) return finalTextCache;
    if (streamError && isRateLimitError(streamError)) {
      finalTextCache = bufferedText;
      return finalTextCache;
    }
    finalTextCache = bufferedText;
    return finalTextCache;
  };

  const getTelemetry = async (): Promise<TurnTelemetry> => {
    if (telemetryCache) return telemetryCache;
    await computeFinal();
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let stepsCount = 0;

    try {
      const usage = await streamResult.totalUsage;
      inputTokens = usage.inputTokens ?? 0;
      outputTokens = usage.outputTokens ?? 0;
      totalTokens = usage.totalTokens ?? inputTokens + outputTokens;
    } catch {
      // Usage unavailable on aborted/mocked error streams
    }

    try {
      const steps = await streamResult.steps;
      stepsCount = steps.length;
    } catch {
      stepsCount = 0;
    }

    telemetryCache = {
      provider: providerLabel,
      model: modelLabel,
      turn_index: currentTurn,
      mode: "model",
      steps: stepsCount,
      tool_calls: state.toolTrace.length,
      tool_errors: state.toolTrace.filter((t) => !t.ok).length,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: totalTokens,
      latency_ms: Date.now() - startedAt,
      rate_limited: rateLimited,
      tool_trace: state.toolTrace,
    };
    log(telemetryCache);
    return telemetryCache;
  };

  return {
    mode: "model",
    textStream: wrappedTextStream(),
    getFinalText: computeFinal,
    getTelemetry,
    getSessionPatch: async () => {
      await computeFinal();
      return {
        turnIndex: currentTurn,
        spokenConstraints: state.spokenConstraints,
        pendingConfirmation: state.pendingConfirmation,
      };
    },
    getPlacedOrder: async () => null,
  };
}
