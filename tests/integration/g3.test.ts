import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { GET as ordersStreamGET } from "@/app/api/orders/stream/route";
import { hashToken } from "@/core/auth";
import { addToCart } from "@/core/cart";
import { placeOrder, previewOrder } from "@/core/orders";
import { createEvalUserAndToken } from "@/core/users";
import { tokens } from "@/db/schema";
import { seedCatalog } from "@/scripts/seed";
import { formatOrderStatusChatMessage, parseKnownStatusParam } from "@/lib/orderStatusMessages";
import { openTestDb, type TestDbHandle } from "../helpers/testDb";

let handle: TestDbHandle | undefined;

function parseSseFrames(raw: string): Array<{ id?: string; event: string; data: Record<string, unknown> }> {
  const frames: Array<{ id?: string; event: string; data: Record<string, unknown> }> = [];
  for (const chunk of raw.split("\n\n")) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    let id: string | undefined;
    let event = "message";
    let dataStr = "";
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("id:")) id = line.slice(3).trim();
      else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
    }
    if (dataStr) {
      frames.push({ id, event, data: JSON.parse(dataStr) as Record<string, unknown> });
    }
  }
  return frames;
}

beforeAll(async () => {
  handle = openTestDb();
  process.env.DATABASE_URL = handle.url;
  await migrate(handle.db, {
    migrationsFolder: path.resolve(process.cwd(), "src/db/migrations"),
  });
  await seedCatalog(handle.db);
}, 30_000);

beforeEach(async () => {
  if (!handle) return;
  process.env.ORDER_SIMULATOR_SPEED = "1";
  await handle.db.execute(
    sql`TRUNCATE TABLE agent_sessions, order_items, orders, confirmations, cart_items, carts, tokens, profiles, users RESTART IDENTITY CASCADE`,
  );
  await seedCatalog(handle.db);
});

afterAll(async () => {
  process.env.ORDER_SIMULATOR_SPEED = "1";
  if (handle) await handle.close();
});

async function createTestUser() {
  const { token } = await createEvalUserAndToken(handle!.db, {
    diet: "veg",
    allergens: [],
    city: "Bengaluru",
  });
  const [tok] = await handle!.db
    .select({ userId: tokens.userId })
    .from(tokens)
    .where(eq(tokens.tokenHash, hashToken(token)))
    .limit(1);
  return { token, userId: tok!.userId };
}

describe("G3 live order tracking SSE", () => {
  it("requires authentication and isolates users from each other's orders", async () => {
    const unauth = await ordersStreamGET(new Request("http://localhost/api/orders/stream"));
    expect(unauth.status).toBe(401);

    const userA = await createTestUser();
    const userB = await createTestUser();

    await addToCart(handle!.db, userB.userId, { dish_id: "D0001", quantity: 1 });
    const prevB = await previewOrder(handle!.db, userB.userId);
    const orderB = await placeOrder(handle!.db, userB.userId, {
      confirmation_id: prevB.confirmation_id,
    });

    // User A cannot subscribe to User B's order_id
    const crossRes = await ordersStreamGET(
      new Request(`http://localhost/api/orders/stream?order_id=${orderB.id}`, {
        headers: { Authorization: `Bearer ${userA.token}` },
      }),
    );
    expect(crossRes.status).toBe(404);

    // User A's stream emits zero events for User B's order
    const streamA = await ordersStreamGET(
      new Request("http://localhost/api/orders/stream?poll_ms=100&max_ms=400", {
        headers: { Authorization: `Bearer ${userA.token}` },
      }),
    );
    expect(streamA.status).toBe(200);
    const framesA = parseSseFrames(await streamA.text());
    expect(framesA.some((f) => f.event === "status")).toBe(false);
    expect(framesA.some((f) => f.event === "done")).toBe(true);
  });

  it("streams status changes, reconnects before timeout without duplicates, and stops at DELIVERED", async () => {
    process.env.ORDER_SIMULATOR_SPEED = "300"; // 420s -> 1.4s
    const user = await createTestUser();
    await addToCart(handle!.db, user.userId, { dish_id: "D0001", quantity: 1 });
    const prev = await previewOrder(handle!.db, user.userId);
    const order = await placeOrder(handle!.db, user.userId, {
      confirmation_id: prev.confirmation_id,
    });

    // Connection 1: short max_ms=450 forces a clean reconnect event before DELIVERED
    const res1 = await ordersStreamGET(
      new Request("http://localhost/api/orders/stream?poll_ms=100&max_ms=450", {
        headers: { Authorization: `Bearer ${user.token}` },
      }),
    );
    expect(res1.status).toBe(200);
    const frames1 = parseSseFrames(await res1.text());
    const statuses1 = frames1.filter((f) => f.event === "status").map((f) => String(f.data.status));
    expect(statuses1.length).toBeGreaterThanOrEqual(1);
    expect(statuses1[0]).toBe("PLACED");
    expect(frames1[frames1.length - 1]?.event).toBe("reconnect");

    // Connection 2: pass ?known=<id>:<lastStatus> just like the UI does on reconnect/reload
    const lastStatus1 = statuses1[statuses1.length - 1]!;
    const res2 = await ordersStreamGET(
      new Request(
        `http://localhost/api/orders/stream?poll_ms=100&max_ms=3000&known=${encodeURIComponent(`${order.id}:${lastStatus1}`)}`,
        { headers: { Authorization: `Bearer ${user.token}` } },
      ),
    );
    expect(res2.status).toBe(200);
    const frames2 = parseSseFrames(await res2.text());
    const statuses2 = frames2.filter((f) => f.event === "status").map((f) => String(f.data.status));

    // No duplicate of already-known statuses across reconnect, and finishes at DELIVERED + done
    expect(statuses2).not.toContain(lastStatus1);
    expect(statuses2[statuses2.length - 1]).toBe("DELIVERED");
    expect(frames2[frames2.length - 1]?.event).toBe("done");

    // Pure formatting & known-param helpers
    expect(parseKnownStatusParam(`${order.id}:ACCEPTED`).get(order.id)).toBe("ACCEPTED");
    expect(
      formatOrderStatusChatMessage({
        order_id: order.id,
        restaurant_name: "Chaat Hub 1",
        status: "OUT_FOR_DELIVERY",
        total_inr: 200,
        eta_minutes: 25,
        updated_at: new Date().toISOString(),
        terminal: false,
      }),
    ).toContain("OUT FOR DELIVERY");
  });
});
