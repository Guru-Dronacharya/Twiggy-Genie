export interface OrderStatusEventPayload {
  order_id: string;
  restaurant_name: string;
  status: string;
  total_inr: number;
  eta_minutes: number;
  updated_at: string;
  terminal: boolean;
}

export const TERMINAL_ORDER_STATUS_SET = new Set(["DELIVERED", "CANCELLED"]);

export function makeOrderStatusKey(orderId: string, status: string): string {
  return `${orderId}:${status}`;
}

export function formatOrderStatusChatMessage(ev: OrderStatusEventPayload): string {
  const shortId = ev.order_id.slice(0, 8);
  switch (ev.status) {
    case "PLACED":
      return `Order \`${shortId}\` at **${ev.restaurant_name}** (₹${ev.total_inr}) is **PLACED** (ETA ~${ev.eta_minutes} min).`;
    case "ACCEPTED":
      return `Order \`${shortId}\` at **${ev.restaurant_name}** was **ACCEPTED** by the restaurant.`;
    case "PREPARING":
      return `Order \`${shortId}\` at **${ev.restaurant_name}** is now **PREPARING**.`;
    case "OUT_FOR_DELIVERY":
      return `Order \`${shortId}\` from **${ev.restaurant_name}** is **OUT FOR DELIVERY**!`;
    case "DELIVERED":
      return `Order \`${shortId}\` from **${ev.restaurant_name}** has been **DELIVERED**. Enjoy your meal!`;
    case "CANCELLED":
      return `Order \`${shortId}\` at **${ev.restaurant_name}** was **CANCELLED**.`;
    default:
      return `Order \`${shortId}\` at **${ev.restaurant_name}** status updated to **${ev.status}**.`;
  }
}

export function parseKnownStatusParam(raw: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  for (const part of raw.split(",")) {
    const idx = part.lastIndexOf(":");
    if (idx <= 0) continue;
    const id = part.slice(0, idx).trim();
    const status = part.slice(idx + 1).trim();
    if (id && status) {
      map.set(id, status);
    }
  }
  return map;
}
