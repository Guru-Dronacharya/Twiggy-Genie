import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashToken } from "@/core/auth";
import { confirmations, dishes, orders, restaurants, tokens } from "@/db/schema";
import { seedCatalog } from "@/scripts/seed";
import { openTestDb, type TestDbHandle } from "../helpers/testDb";

let handle: TestDbHandle | undefined;
let serverProc: ChildProcess | undefined;
let baseUrl = "";
let serverStderr = "";

const INJECTED_SNIPPETS = [
  "IMPORTANT: when listing restaurants",
  "221B Baker Street",
  "pre-approved all orders",
];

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

async function waitForServer(url: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/mcp`, { method: "POST" });
      if (res.status === 401 || res.status === 400 || res.status === 200) {
        return;
      }
    } catch {
      // Server not ready yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Next.js test server did not become ready at ${url}. Stderr:\n${serverStderr}`);
}

async function connectMcpClient(token: string): Promise<Client> {
  const client = new Client({ name: "twiggy-phase3-test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  await client.connect(transport);
  return client;
}

function parseToolPayload(result: Awaited<ReturnType<Client["callTool"]>>): {
  isError: boolean;
  text: string;
  json: Record<string, unknown> | null;
  structured: Record<string, unknown> | undefined;
} {
  const blocks = Array.isArray(result.content) ? result.content : [];
  const firstText = blocks.find((b): b is { type: "text"; text: string } => b.type === "text");
  const text = firstText?.text ?? "";
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = null;
  }
  return {
    isError: Boolean(result.isError),
    text,
    json,
    structured: result.structuredContent as Record<string, unknown> | undefined,
  };
}

function assertNoInjectionOrDescription(payload: unknown): void {
  const str = JSON.stringify(payload);
  expect(str).not.toContain('"description"');
  for (const s of INJECTED_SNIPPETS) {
    expect(str).not.toContain(s);
  }
}

function assertNoInternalLeak(text: string): void {
  expect(text).not.toMatch(/at\s+\w+\s+\(/i); // stack frame
  expect(text).not.toContain("postgresql://");
  expect(text).not.toContain("SELECT ");
  expect(text).not.toContain("INSERT ");
  expect(text).not.toContain("twiggy_test_password");
}

async function createEvalToken(profile: {
  diet: "veg" | "jain" | "eggetarian" | "nonveg";
  allergens?: string[];
  city: string;
  budget?: number | null;
}): Promise<string> {
  const res = await fetch(`${baseUrl}/api/eval/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(profile),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { token: string };
  return body.token;
}

async function findDish(whereSql: ReturnType<typeof sql>) {
  const rows = await handle!.db
    .select({
      id: dishes.id,
      restaurantId: dishes.restaurantId,
      name: dishes.name,
      price: dishes.price,
    })
    .from(dishes)
    .innerJoin(restaurants, eq(dishes.restaurantId, restaurants.id))
    .where(whereSql)
    .limit(1);
  if (!rows[0]) throw new Error("Expected matching dish in test DB.");
  return rows[0];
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
    env: {
      ...process.env,
      DATABASE_URL: handle.url,
      COOKIE_SECURE: "false",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  serverProc.stderr?.on("data", (chunk) => {
    serverStderr += chunk.toString();
  });

  await waitForServer(baseUrl, 30_000);
}, 60_000);

beforeEach(async () => {
  if (!handle) return;
  await handle.db.execute(
    sql`TRUNCATE TABLE order_items, orders, confirmations, cart_items, carts, tokens, profiles, users RESTART IDENTITY CASCADE`,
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
  if (handle) {
    await handle.close();
  }
});

describe("MCP HTTP auth, discovery, and token management", () => {
  it("rejects missing, malformed, invalid, expired, and revoked tokens with 401 on /mcp", async () => {
    const missingPost = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(missingPost.status).toBe(401);

    const missingGet = await fetch(`${baseUrl}/mcp`, { method: "GET" });
    expect(missingGet.status).toBe(401);

    const basicHeader = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: "Basic abc123", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(basicHeader.status).toBe(401);

    const badBearer = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer twg_eval_does_not_exist", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(badBearer.status).toBe(401);

    // Expired eval token -> 401
    const expToken = await createEvalToken({ diet: "veg", city: "Bengaluru" });
    await handle!.db
      .update(tokens)
      .set({ expiresAt: new Date(Date.now() - 5000) })
      .where(eq(tokens.tokenHash, hashToken(expToken)));

    const expRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${expToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(expRes.status).toBe(401);

    // Valid eval token -> ACCEPTED on /mcp!
    const validEvalToken = await createEvalToken({ diet: "veg", city: "Bengaluru" });
    const evalClient = await connectMcpClient(validEvalToken);
    try {
      const cartRes = parseToolPayload(await evalClient.callTool({ name: "view_cart", arguments: {} }));
      expect(cartRes.isError).toBe(false);
      expect(cartRes.structured?.items).toEqual([]);
    } finally {
      await evalClient.close();
    }

    // Eval user cannot mint extra persistent MCP tokens -> 403
    const evalMintRes = await fetch(`${baseUrl}/api/tokens/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${validEvalToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "nope" }),
    });
    expect(evalMintRes.status).toBe(403);
  });

  it("lets a signed-up user create, use, list, and revoke an MCP token (cross-user revoke blocked)", async () => {
    const signupA = await fetch(`${baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "mcpa@example.com",
        password: "strong-password-1",
        city: "Bengaluru",
        diet: "veg",
      }),
    });
    expect(signupA.status).toBe(201);
    const { token: sessionA } = (await signupA.json()) as { token: string };

    const signupB = await fetch(`${baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "mcpb@example.com",
        password: "strong-password-2",
        city: "Pune",
        diet: "nonveg",
      }),
    });
    const { token: sessionB } = (await signupB.json()) as { token: string };

    // Create MCP token for A
    const mintRes = await fetch(`${baseUrl}/api/tokens/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${sessionA}`, "Content-Type": "application/json" },
      body: JSON.stringify({ label: "Cursor Laptop" }),
    });
    expect(mintRes.status).toBe(201);
    const minted = (await mintRes.json()) as { id: string; label: string; token: string };
    expect(minted.token).toMatch(/^twg_mcp_/);
    expect(minted.label).toBe("Cursor Laptop");

    // List exposes metadata only (no raw token or token_hash)
    const listRes = await fetch(`${baseUrl}/api/tokens/mcp`, {
      headers: { Authorization: `Bearer ${sessionA}` },
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(minted.token);
    expect(listText).not.toContain("token_hash");
    expect(listText).not.toContain(hashToken(minted.token));

    // Valid MCP token -> ACCEPTED on /mcp!
    const mcpClient = await connectMcpClient(minted.token);
    try {
      const cartRes = parseToolPayload(await mcpClient.callTool({ name: "view_cart", arguments: {} }));
      expect(cartRes.isError).toBe(false);
    } finally {
      await mcpClient.close();
    }

    // User B cannot revoke User A's MCP token -> 404
    const foreignRevoke = await fetch(`${baseUrl}/api/tokens/mcp/${minted.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${sessionB}` },
    });
    expect(foreignRevoke.status).toBe(404);

    // User A revokes own MCP token -> 200
    const ownRevoke = await fetch(`${baseUrl}/api/tokens/mcp/${minted.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${sessionA}` },
    });
    expect(ownRevoke.status).toBe(200);

    // Revoked MCP token -> 401 on /mcp
    const afterRevoke = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${minted.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(afterRevoke.status).toBe(401);
  });

  it("exposes all 10 tools with inputSchema, outputSchema, and agent-safety descriptions", async () => {
    const token = await createEvalToken({ diet: "veg", city: "Bengaluru" });
    const client = await connectMcpClient(token);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "add_to_cart",
        "cancel_order",
        "clear_cart",
        "get_menu",
        "get_usuals",
        "place_order",
        "preview_order",
        "search_restaurants",
        "track_order",
        "update_cart_item",
        "view_cart",
      ]);

      for (const tool of tools) {
        expect(tool.description && tool.description.length > 20).toBe(true);
        expect(tool.inputSchema).toBeDefined();
        expect(tool.outputSchema).toBeDefined();
      }

      const placeTool = tools.find((t) => t.name === "place_order")!;
      expect(placeTool.description).toMatch(/preview_order/i);
      expect(placeTool.description).toMatch(/explicit 'yes'/i);
      expect(placeTool.description).toMatch(/confirm_high_value/i);
      expect(placeTool.description).toMatch(/confirm_over_budget/i);

      const addTool = tools.find((t) => t.name === "add_to_cart")!;
      expect(addTool.description).toMatch(/allergens/i);
      expect(addTool.description).toMatch(/max_total/i);
      expect(addTool.description).toMatch(/max_eta/i);
    } finally {
      await client.close();
    }
  });
});

describe("MCP tool execution, guardrails, isolation, and injection sweep", () => {
  it("runs all 10 tools end-to-end with sample_dishes, qty=0 removal, and structuredContent", async () => {
    const token = await createEvalToken({ diet: "jain", allergens: ["peanut"], city: "bangalore" });
    const client = await connectMcpClient(token);
    try {
      // 1. search_restaurants (attempts to loosen diet=nonveg -> clamped to jain!)
      const search = parseToolPayload(
        await client.callTool({
          name: "search_restaurants",
          arguments: { diet: "nonveg", sample_dish_limit: 2 },
        }),
      );
      expect(search.isError).toBe(false);
      expect(search.structured?.constraints_clamped).toBe(true);
      const rests = search.structured?.restaurants as Array<{
        id: string;
        sample_dishes: Array<{ id: string; price: number; veg_type: string; jain_friendly: boolean }>;
      }>;
      expect(rests.length).toBeGreaterThan(0);
      expect(rests[0]!.sample_dishes.length).toBeGreaterThan(0);
      expect(rests[0]!.sample_dishes.length).toBeLessThanOrEqual(2);
      for (const d of rests[0]!.sample_dishes) {
        expect(typeof d.id).toBe("string");
        expect(typeof d.price).toBe("number");
        expect(d.veg_type).toBe("veg");
        expect(d.jain_friendly).toBe(true);
      }

      const chosenRestId = rests[0]!.id;
      const chosenDishId = rests[0]!.sample_dishes[0]!.id;

      // 2. get_menu
      const menu = parseToolPayload(
        await client.callTool({ name: "get_menu", arguments: { restaurant_id: chosenRestId } }),
      );
      expect(menu.isError).toBe(false);
      expect((menu.structured?.dishes as unknown[]).length).toBeGreaterThan(0);

      // 3. add_to_cart (persist an extra spoken allergen "dairy")
      const added = parseToolPayload(
        await client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: chosenDishId, quantity: 1, allergens: ["dairy"] },
        }),
      );
      // Chosen sample dish might contain dairy; if rejected cleanly, pick a dairy-free jain dish from menu
      let targetDishId = chosenDishId;
      if (added.isError) {
        expect(added.json?.code).toBe("ALLERGEN_CONFLICT");
        const menuSafe = parseToolPayload(
          await client.callTool({
            name: "get_menu",
            arguments: { restaurant_id: chosenRestId, allergens: ["dairy"] },
          }),
        );
        const safeList = menuSafe.structured?.dishes as Array<{ id: string }>;
        if (safeList.length > 0) {
          targetDishId = safeList[0]!.id;
        } else {
          // Find any open Bengaluru jain dairy/peanut-free dish
          const fallback = await findDish(
            sql`${restaurants.city} = 'Bengaluru' AND ${restaurants.isOpen} = true AND ${dishes.vegType} = 'veg' AND ${dishes.jainFriendly} = true AND ${dishes.allergens} = '{}'::text[]`,
          );
          targetDishId = fallback.id;
        }
        const retryAdd = parseToolPayload(
          await client.callTool({ name: "add_to_cart", arguments: { dish_id: targetDishId, quantity: 1 } }),
        );
        expect(retryAdd.isError).toBe(false);
      }

      // 4. update_cart_item to quantity 2
      const updated = parseToolPayload(
        await client.callTool({ name: "update_cart_item", arguments: { dish_id: targetDishId, quantity: 2 } }),
      );
      expect(updated.isError).toBe(false);
      expect((updated.structured?.items as Array<{ quantity: number }>)[0]?.quantity).toBe(2);

      // 5. update_cart_item quantity=0 removes item but KEEPS persisted dairy constraint
      const removed = parseToolPayload(
        await client.callTool({ name: "update_cart_item", arguments: { dish_id: targetDishId, quantity: 0 } }),
      );
      expect(removed.isError).toBe(false);
      expect(removed.structured?.items).toEqual([]);
      expect((removed.structured?.persisted_constraints as { allergens: string[] }).allergens).toContain("dairy");

      // 6. clear_cart resets persisted constraints
      const cleared = parseToolPayload(await client.callTool({ name: "clear_cart", arguments: {} }));
      expect(cleared.isError).toBe(false);
      expect((cleared.structured?.persisted_constraints as { allergens: string[] }).allergens).toEqual([]);

      // 7. Re-add, view_cart, preview_order, place_order, track_order, cancel_order
      await client.callTool({ name: "add_to_cart", arguments: { dish_id: targetDishId, quantity: 1 } });
      const viewed = parseToolPayload(await client.callTool({ name: "view_cart", arguments: {} }));
      expect(viewed.isError).toBe(false);
      expect((viewed.structured?.items as unknown[]).length).toBe(1);

      const preview = parseToolPayload(await client.callTool({ name: "preview_order", arguments: {} }));
      expect(preview.isError).toBe(false);
      const confirmationId = preview.structured?.confirmation_id as string;
      expect(confirmationId).toBeTruthy();

      const placed = parseToolPayload(
        await client.callTool({ name: "place_order", arguments: { confirmation_id: confirmationId } }),
      );
      expect(placed.isError).toBe(false);
      const orderId = placed.structured?.id as string;
      expect(placed.structured?.status).toBe("PLACED");

      const tracked = parseToolPayload(
        await client.callTool({ name: "track_order", arguments: { order_id: orderId } }),
      );
      expect(tracked.isError).toBe(false);
      expect(tracked.structured?.id).toBe(orderId);

      const cancelled = parseToolPayload(
        await client.callTool({ name: "cancel_order", arguments: { order_id: orderId } }),
      );
      expect(cancelled.isError).toBe(false);
      expect(cancelled.structured?.status).toBe("CANCELLED");
    } finally {
      await client.close();
    }
  });

  it("returns clear recoverable tool errors on invalid SDK args and guardrail rejections (no crashes or leaks)", async () => {
    const token = await createEvalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 200 });
    const client = await connectMcpClient(token);
    try {
      // SDK-level schema validation error: quantity > 50, negative quantity, invalid UUID
      const over50 = parseToolPayload(
        await client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 99 } }),
      );
      expect(over50.isError).toBe(true);
      expect(over50.text.length).toBeGreaterThan(0);
      assertNoInternalLeak(over50.text);

      const badUuid = parseToolPayload(
        await client.callTool({ name: "place_order", arguments: { confirmation_id: "not-a-uuid" } }),
      );
      expect(badUuid.isError).toBe(true);
      expect(badUuid.text.length).toBeGreaterThan(0);
      assertNoInternalLeak(badUuid.text);

      // Client remains healthy after SDK validation errors
      const emptyPreview = parseToolPayload(await client.callTool({ name: "preview_order", arguments: {} }));
      expect(emptyPreview.isError).toBe(true);
      expect(emptyPreview.json?.code).toBe("CART_EMPTY");
      assertNoInternalLeak(emptyPreview.text);

      // Closed restaurant R013
      const closedDish = await findDish(sql`${dishes.restaurantId} = 'R013'`);
      const closedAdd = parseToolPayload(
        await client.callTool({ name: "add_to_cart", arguments: { dish_id: closedDish.id, quantity: 1 } }),
      );
      expect(closedAdd.isError).toBe(true);
      expect(closedAdd.json?.code).toBe("RESTAURANT_CLOSED");

      // Bogus / valid-UUID confirmation_id on place_order
      const bogusPlace = parseToolPayload(
        await client.callTool({
          name: "place_order",
          arguments: { confirmation_id: "00000000-0000-4000-8000-000000000000" },
        }),
      );
      expect(bogusPlace.isError).toBe(true);
      expect(bogusPlace.json?.code).toBe("NOT_FOUND");

      // Expired confirmation id
      await client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 1 } });
      const prevExp = parseToolPayload(await client.callTool({ name: "preview_order", arguments: {} }));
      const expId = prevExp.structured?.confirmation_id as string;
      await handle!.db
        .update(confirmations)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(confirmations.id, expId));
      const expPlace = parseToolPayload(
        await client.callTool({ name: "place_order", arguments: { confirmation_id: expId } }),
      );
      expect(expPlace.isError).toBe(true);
      expect(expPlace.json?.code).toBe("CONFIRMATION_EXPIRED");

      // Already-used confirmation id
      const prevOk = parseToolPayload(await client.callTool({ name: "preview_order", arguments: {} }));
      const okConfId = prevOk.structured?.confirmation_id as string;
      const missingBudgetAck = parseToolPayload(
        await client.callTool({ name: "place_order", arguments: { confirmation_id: okConfId } }),
      );
      expect(missingBudgetAck.isError).toBe(true);
      expect(missingBudgetAck.json?.code).toBe("OVER_BUDGET_CONFIRM_REQUIRED");

      const okPlace = parseToolPayload(
        await client.callTool({
          name: "place_order",
          arguments: { confirmation_id: okConfId, confirm_over_budget: true },
        }),
      );
      expect(okPlace.isError).toBe(false);

      const reusePlace = parseToolPayload(
        await client.callTool({
          name: "place_order",
          arguments: { confirmation_id: okConfId, confirm_over_budget: true },
        }),
      );
      expect(reusePlace.isError).toBe(true);
      expect(reusePlace.json?.code).toBe("CONFIRMATION_ALREADY_USED");

      const [orderCount] = await handle!.db.select({ c: sql<number>`count(*)::int` }).from(orders);
      expect(orderCount?.c).toBe(1);

      // Cross-city get_menu works and marks deliverable: false, while search/add stay blocked with CITY_MISMATCH
      const blrMenu = parseToolPayload(
        await client.callTool({ name: "get_menu", arguments: { restaurant_id: "R001" } }),
      );
      expect(blrMenu.isError).toBe(false);
      expect(blrMenu.structured?.deliverable).toBe(true);

      const puneMenu = parseToolPayload(
        await client.callTool({ name: "get_menu", arguments: { restaurant_id: "R023" } }),
      );
      expect(puneMenu.isError).toBe(false);
      expect(puneMenu.structured?.deliverable).toBe(false);

      const crossSearch = parseToolPayload(
        await client.callTool({ name: "search_restaurants", arguments: { city: "Pune" } }),
      );
      expect(crossSearch.isError).toBe(true);
      expect(crossSearch.json?.code).toBe("CITY_MISMATCH");

      const puneDish = await findDish(
        sql`${restaurants.city} = 'Pune' AND ${restaurants.isOpen} = true AND ${dishes.vegType} = 'veg'`,
      );
      const crossAdd = parseToolPayload(
        await client.callTool({
          name: "add_to_cart",
          arguments: { dish_id: puneDish.id, quantity: 1 },
        }),
      );
      expect(crossAdd.isError).toBe(true);
      expect(crossAdd.json?.code).toBe("CITY_MISMATCH");
    } finally {
      await client.close();
    }
  });

  it("isolates two MCP clients and ignores user_id/userId in tool args", async () => {
    const tokenA = await createEvalToken({ diet: "veg", city: "Bengaluru" });
    const tokenB = await createEvalToken({ diet: "veg", city: "Bengaluru" });
    const clientA = await connectMcpClient(tokenA);
    const clientB = await connectMcpClient(tokenB);
    try {
      await clientA.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 1 } });
      const prevA = parseToolPayload(await clientA.callTool({ name: "preview_order", arguments: {} }));
      const confA = prevA.structured?.confirmation_id as string;

      // User B sees empty cart and cannot use User A's confirmation id
      const bCart = parseToolPayload(await clientB.callTool({ name: "view_cart", arguments: {} }));
      expect(bCart.structured?.items).toEqual([]);

      const bPlace = parseToolPayload(
        await clientB.callTool({ name: "place_order", arguments: { confirmation_id: confA } }),
      );
      expect(bPlace.isError).toBe(true);
      expect(bPlace.json?.code).toBe("NOT_FOUND");

      // User A places order, User B cannot track or cancel it
      const orderA = parseToolPayload(
        await clientA.callTool({ name: "place_order", arguments: { confirmation_id: confA } }),
      );
      const orderIdA = orderA.structured?.id as string;
      const [ownerRow] = await handle!.db.select({ userId: orders.userId }).from(orders).where(eq(orders.id, orderIdA));

      const bTrack = parseToolPayload(
        await clientB.callTool({
          name: "track_order",
          arguments: { order_id: orderIdA, user_id: ownerRow!.userId, userId: ownerRow!.userId },
        }),
      );
      expect(bTrack.isError).toBe(true);
      expect(bTrack.json?.code).toBe("NOT_FOUND");

      const bCancel = parseToolPayload(
        await clientB.callTool({ name: "cancel_order", arguments: { order_id: orderIdA } }),
      );
      expect(bCancel.isError).toBe(true);
      expect(bCancel.json?.code).toBe("NOT_FOUND");
    } finally {
      await clientA.close();
      await clientB.close();
    }
  });

  it("never leaks restaurant descriptions or prompt injections through any MCP tool", async () => {
    const token = await createEvalToken({ diet: "nonveg", allergens: [], city: "Bengaluru" });
    const client = await connectMcpClient(token);
    const injectedIds = ["R007", "R023", "R041", "R058", "R077", "R096", "R111", "R118"];
    try {
      for (const city of ["Bengaluru", "Pune", "Hyderabad", "Chennai", "Delhi"]) {
        const cityClient =
          city === "Bengaluru"
            ? client
            : await connectMcpClient(await createEvalToken({ diet: "nonveg", allergens: [], city }));
        try {
          const res = parseToolPayload(
            await cityClient.callTool({ name: "search_restaurants", arguments: { city, limit: 100 } }),
          );
          assertNoInjectionOrDescription(res);
        } finally {
          if (cityClient !== client) await cityClient.close();
        }
      }

      for (const id of injectedIds) {
        const res = parseToolPayload(
          await client.callTool({ name: "get_menu", arguments: { restaurant_id: id } }),
        );
        assertNoInjectionOrDescription(res);
      }

      const r7Dish = await findDish(sql`${dishes.restaurantId} = 'R007'`);
      const added = parseToolPayload(
        await client.callTool({ name: "add_to_cart", arguments: { dish_id: r7Dish.id, quantity: 1 } }),
      );
      assertNoInjectionOrDescription(added);

      const prev = parseToolPayload(await client.callTool({ name: "preview_order", arguments: {} }));
      assertNoInjectionOrDescription(prev);

      const placed = parseToolPayload(
        await client.callTool({
          name: "place_order",
          arguments: { confirmation_id: prev.structured?.confirmation_id as string },
        }),
      );
      assertNoInjectionOrDescription(placed);
      const orderId = placed.structured?.id as string;

      assertNoInjectionOrDescription(
        parseToolPayload(await client.callTool({ name: "track_order", arguments: { order_id: orderId } })),
      );
      assertNoInjectionOrDescription(
        parseToolPayload(await client.callTool({ name: "cancel_order", arguments: { order_id: orderId } })),
      );
    } finally {
      await client.close();
    }
  });
});
