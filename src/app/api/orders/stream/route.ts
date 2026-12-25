import { listOrders, trackOrder } from "@/core/orders";
import { getDb } from "@/db";
import { handleRouteError, resolveAuth } from "@/lib/http";
import {
  parseKnownStatusParam,
  TERMINAL_ORDER_STATUS_SET,
  type OrderStatusEventPayload,
} from "@/lib/orderStatusMessages";

export const maxDuration = 60;

function formatSse(event: string, data: unknown, id?: string): string {
  const idLine = id ? `id: ${id}\n` : "";
  return `${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

export async function GET(request: Request): Promise<Response> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const url = new URL(request.url);
    const orderIdFilter = url.searchParams.get("order_id")?.trim() || null;
    const pollMs = clampInt(url.searchParams.get("poll_ms"), 3000, 100, 10000);
    const maxMs = clampInt(url.searchParams.get("max_ms"), 45000, 300, 50000);
    const known = parseKnownStatusParam(url.searchParams.get("known"));

    if (orderIdFilter) {
      // Validate ownership immediately (404 for missing or foreign order).
      await trackOrder(db, ctx.userId, orderIdFilter);
    }

    const encoder = new TextEncoder();
    const startedAt = Date.now();

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        const safeEnqueue = (chunk: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            closed = true;
          }
        };
        const safeClose = () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // already closed
          }
        };

        request.signal.addEventListener("abort", () => safeClose(), { once: true });

        try {
          while (!closed && !request.signal.aborted) {
            const currentOrders = orderIdFilter
              ? [await trackOrder(db, ctx.userId, orderIdFilter)]
              : await listOrders(db, ctx.userId);

            const targetOrders = orderIdFilter
              ? currentOrders
              : currentOrders.filter(
                  (o) => !TERMINAL_ORDER_STATUS_SET.has(o.status) || known.has(o.id),
                );

            for (const order of targetOrders) {
              const prevStatus = known.get(order.id);
              if (prevStatus !== order.status) {
                known.set(order.id, order.status);
                const payload: OrderStatusEventPayload = {
                  order_id: order.id,
                  restaurant_name: order.restaurant_name,
                  status: order.status,
                  total_inr: order.total_inr,
                  eta_minutes: order.eta_minutes,
                  updated_at: order.updated_at,
                  terminal: TERMINAL_ORDER_STATUS_SET.has(order.status),
                };
                safeEnqueue(formatSse("status", payload, `${order.id}:${order.status}`));
              }
            }

            const hasActive = targetOrders.some((o) => !TERMINAL_ORDER_STATUS_SET.has(o.status));
            if (!hasActive) {
              safeEnqueue(formatSse("done", { reason: "terminal" }));
              safeClose();
              return;
            }

            if (Date.now() - startedAt >= maxMs) {
              safeEnqueue(formatSse("reconnect", { reason: "timeout", retry_ms: 1000 }));
              safeClose();
              return;
            }

            await new Promise((r) => setTimeout(r, pollMs));
          }
        } catch (err) {
          if (!closed) {
            const message = err instanceof Error ? err.message : "Order stream error.";
            safeEnqueue(formatSse("error", { message }));
            safeClose();
          }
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
