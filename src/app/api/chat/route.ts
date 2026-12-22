import type { ModelMessage } from "ai";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getAgentConfig, getRequiredMcpUrl } from "@/agent/config";
import { runGenieTurn } from "@/agent/runner";
import { getOrCreateAgentSession, saveAgentSessionState } from "@/agent/session";
import { getDb } from "@/db";
import { extractRawAuthToken, handleRouteError, parseJsonBody, resolveAuth } from "@/lib/http";

export const maxDuration = 60;

const chatMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().max(4000),
});

const chatRequestSchema = z.object({
  session_id: z.uuid().optional(),
  messages: z.array(chatMessageSchema).min(1).max(30),
  confirm_action: z
    .object({
      confirmation_id: z.uuid(),
    })
    .optional(),
});

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function POST(request: Request): Promise<Response> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const userToken = extractRawAuthToken(request);
    if (!userToken) {
      return NextResponse.json(
        { error: { code: "UNAUTHORIZED", message: "Authentication required." } },
        { status: 401 },
      );
    }

    const body = await parseJsonBody(request);
    const input = chatRequestSchema.parse(body);

    // MCP_URL strictly comes from env var — NEVER from request Host headers.
    const mcpUrl = getRequiredMcpUrl();
    const cfg = getAgentConfig();
    const session = await getOrCreateAgentSession(db, ctx.userId, input.session_id);

    const lastUserMessage = [...input.messages].reverse().find((m) => m.role === "user");
    const userText = lastUserMessage?.content ?? "";
    const modelMessages: ModelMessage[] = input.messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));

    const turn = await runGenieTurn({
      userToken,
      mcpUrl,
      session,
      messages: modelMessages,
      userText,
      confirmAction: input.confirm_action ?? null,
      maxSteps: cfg.maxSteps,
      maxRetries: cfg.maxRetries,
      maxHistoryMessages: cfg.maxHistoryMessages,
    });

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const delta of turn.textStream) {
            controller.enqueue(encoder.encode(sseEvent("text", { delta })));
          }

          const patch = await turn.getSessionPatch();
          const updatedSession = await saveAgentSessionState(db, ctx.userId, session.id, patch);
          const telemetry = await turn.getTelemetry();
          const placedOrder = await turn.getPlacedOrder();

          controller.enqueue(encoder.encode(sseEvent("tool_trace", { tools: telemetry.tool_trace })));
          controller.enqueue(encoder.encode(sseEvent("session", { session: updatedSession })));
          if (placedOrder) {
            controller.enqueue(encoder.encode(sseEvent("order", { order: placedOrder })));
          }
          controller.enqueue(
            encoder.encode(
              sseEvent("meta", {
                mode: telemetry.mode,
                steps: telemetry.steps,
                tool_calls: telemetry.tool_calls,
                tool_errors: telemetry.tool_errors,
                total_tokens: telemetry.total_tokens,
                latency_ms: telemetry.latency_ms,
                rate_limited: telemetry.rate_limited,
              }),
            ),
          );
          controller.enqueue(encoder.encode(sseEvent("done", { ok: true })));
        } catch (err) {
          console.error("Chat stream error:", err);
          controller.enqueue(
            encoder.encode(
              sseEvent("error", {
                code: "CHAT_ERROR",
                message: "Genie encountered an error while responding. Please try again.",
              }),
            ),
          );
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
