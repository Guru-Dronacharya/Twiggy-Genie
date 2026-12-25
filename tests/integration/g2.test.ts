import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashToken } from "@/core/auth";
import { addToCart, clearCart } from "@/core/cart";
import { cancelOrder, placeOrder, previewOrder } from "@/core/orders";
import { createEvalUserAndToken, updateProfileByUserId } from "@/core/users";
import { dishes, restaurants, tokens } from "@/db/schema";
import { seedCatalog } from "@/scripts/seed";
import { openTestDb, type TestDbHandle } from "../helpers/testDb";

let handle: TestDbHandle | undefined;
let serverProc: ChildProcess | undefined;
let baseUrl = "";
let serverStderr = "";

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not determine free port."));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

async function waitForServer(url: string, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/mcp`, { method: "POST" });
      if (res.status === 401 || res.status === 400 || res.status === 200) return;
    } catch {
      // booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Server did not start at ${url}.\n${serverStderr}`);
}

async function connectMcpClient(token: string): Promise<Client> {
  const client = new Client({ name: "g2-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

async function createUser() {
  const { token } = await createEvalUserAndToken(handle!.db, {
    diet: "nonveg",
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

beforeAll(async () => {
  handle = openTestDb();
  await migrate(handle.db, {
    migrationsFolder: path.resolve(process.cwd(), "src/db/migrations"),
  });
  await seedCatalog(handle.db);

  const port = await getFreePort();
  baseUrl = `http://127.0.0.1:${port}`;
  const nextBin = path.resolve(process.cwd(), "node_modules/next/dist/bin/next");

  serverProc = spawn(process.execPath, [nextBin, "start", "-H", "127.0.0.1", "-p", String(port)], {
    env: { ...process.env, DATABASE_URL: handle.url, COOKIE_SECURE: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProc.stderr?.on("data", (c) => {
    serverStderr += c.toString();
  });
  await waitForServer(baseUrl, 30_000);
}, 60_000);

beforeEach(async () => {
  if (!handle) return;
  await handle.db.execute(
    sql`TRUNCATE TABLE agent_sessions, order_items, orders, confirmations, cart_items, carts, tokens, profiles, users RESTART IDENTITY CASCADE`,
  );
  await seedCatalog(handle.db);
});

afterAll(async () => {
  if (serverProc && serverProc.exitCode === null) {
    serverProc.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (serverProc && serverProc.exitCode === null) serverProc.kill("SIGKILL");
        resolve();
      }, 3000);
      serverProc?.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  if (handle) await handle.close();
});

describe("G2 preference memory (get_usuals)", () => {
  it("reports has_history=false when user has no non-cancelled orders", async () => {
    const { token, userId } = await createUser();

    // Place one order and cancel it -> still no non-cancelled history
    await addToCart(handle!.db, userId, { dish_id: "D0001", quantity: 1 });
    const prev = await previewOrder(handle!.db, userId);
    const ord = await placeOrder(handle!.db, userId, { confirmation_id: prev.confirmation_id });
    await cancelOrder(handle!.db, userId, ord.id);

    const client = await connectMcpClient(token);
    try {
      const res = await client.callTool({ name: "get_usuals", arguments: {} });
      const data = res.structuredContent as { has_history: boolean; usuals: unknown[] };
      expect(res.isError).toBeFalsy();
      expect(data.has_history).toBe(false);
      expect(data.usuals).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("derives usuals, filters by restaurant_query, re-checks diet/allergens/open/city/live price, and is read-only", async () => {
    const { token, userId } = await createUser();

    // Find a veg peanut dish and a nonveg dish in open Bengaluru restaurants
    const [vegPeanutDish] = await handle!.db
      .select({ id: dishes.id, restaurantId: dishes.restaurantId, price: dishes.price })
      .from(dishes)
      .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
      .where(
        sql`${restaurants.city} = 'Bengaluru' AND ${restaurants.isOpen} = true AND ${dishes.vegType} = 'veg' AND 'peanut' = ANY(${dishes.allergens})`,
      )
      .limit(1);

    const [safeVegDish] = await handle!.db
      .select({
        id: dishes.id,
        restaurantId: dishes.restaurantId,
        restName: restaurants.name,
        price: dishes.price,
      })
      .from(dishes)
      .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
      .where(
        sql`${restaurants.city} = 'Bengaluru' AND ${restaurants.isOpen} = true AND ${dishes.vegType} = 'veg' AND ${dishes.allergens} = '{}'::text[] AND ${dishes.id} <> ${vegPeanutDish!.id}`,
      )
      .limit(1);

    // Order vegPeanutDish once, and safeVegDish twice
    for (const dishId of [vegPeanutDish!.id, safeVegDish!.id, safeVegDish!.id]) {
      await addToCart(handle!.db, userId, { dish_id: dishId, quantity: 1 });
      const p = await previewOrder(handle!.db, userId);
      await placeOrder(handle!.db, userId, { confirmation_id: p.confirmation_id });
    }

    // Update live price of safeVegDish and add peanut allergy to profile
    const newPrice = safeVegDish!.price + 45;
    await handle!.db.update(dishes).set({ price: newPrice }).where(eq(dishes.id, safeVegDish!.id));
    await updateProfileByUserId(handle!.db, userId, { allergens: ["peanut"] });

    const client = await connectMcpClient(token);
    try {
      // 1. Peanut dish is filtered out; safeVegDish reflects live updated price and order_count=2
      const r1 = await client.callTool({ name: "get_usuals", arguments: {} });
      const d1 = r1.structuredContent as {
        has_history: boolean;
        filtered_out_count: number;
        usuals: Array<{ dish_id: string; current_price_inr: number; order_count: number; restaurant_name: string }>;
      };
      expect(d1.has_history).toBe(true);
      expect(d1.filtered_out_count).toBe(1);
      expect(d1.usuals.map((u) => u.dish_id)).toEqual([safeVegDish!.id]);
      expect(d1.usuals[0]?.current_price_inr).toBe(newPrice);
      expect(d1.usuals[0]?.order_count).toBe(2);

      // 2. restaurant_query filters for "the usual from X"
      const r2 = await client.callTool({
        name: "get_usuals",
        arguments: { restaurant_query: safeVegDish!.restName },
      });
      const d2 = r2.structuredContent as { usuals: Array<{ dish_id: string }> };
      expect(d2.usuals.map((u) => u.dish_id)).toEqual([safeVegDish!.id]);

      // 3. Read-only: no active cart was created by get_usuals
      const cartRes = await client.callTool({ name: "view_cart", arguments: {} });
      expect((cartRes.structuredContent as { items: unknown[] }).items).toEqual([]);

      // 4. Closing the restaurant filters it out
      await handle!.db
        .update(restaurants)
        .set({ isOpen: false })
        .where(eq(restaurants.id, safeVegDish!.restaurantId));
      const r3 = await client.callTool({ name: "get_usuals", arguments: {} });
      expect((r3.structuredContent as { usuals: unknown[] }).usuals).toEqual([]);

      // Re-open restaurant, then switch profile city -> filtered out
      await handle!.db
        .update(restaurants)
        .set({ isOpen: true })
        .where(eq(restaurants.id, safeVegDish!.restaurantId));
      await updateProfileByUserId(handle!.db, userId, { city: "Mumbai" });
      const r4 = await client.callTool({ name: "get_usuals", arguments: {} });
      expect((r4.structuredContent as { usuals: unknown[] }).usuals).toEqual([]);
    } finally {
      await clearCart(handle!.db, userId).catch(() => {});
      await client.close();
    }
  });
});
