import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PREVIEW_CONFIRM_PROMPT, runGenieTurn, type TurnTelemetry } from "@/agent/runner";
import { createAgentSession, getOrCreateAgentSession, saveAgentSessionState } from "@/agent/session";
import { updateCartItem } from "@/core/cart";
import { updateProfileByUserId } from "@/core/users";
import { agentSessions, dishes, orders, tokens } from "@/db/schema";
import { hashToken } from "@/core/auth";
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
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Next.js server did not start at ${url}. Stderr:\n${serverStderr}`);
}

async function createEvalUser(profile: {
  diet: "veg" | "jain" | "eggetarian" | "nonveg";
  allergens?: string[];
  city: string;
  budget?: number | null;
}): Promise<{ token: string; userId: string }> {
  const res = await fetch(`${baseUrl}/api/eval/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(profile),
  });
  expect(res.status).toBe(200);
  const { token } = (await res.json()) as { token: string };
  const [tok] = await handle!.db
    .select({ userId: tokens.userId })
    .from(tokens)
    .where(eq(tokens.tokenHash, hashToken(token)));
  return { token, userId: tok!.userId };
}

function mockFinish(inputTokens = 50, outputTokens = 20) {
  return {
    type: "finish" as const,
    finishReason: { unified: "stop" as const, raw: undefined },
    logprobs: undefined,
    usage: {
      inputTokens: { total: inputTokens, noCache: inputTokens, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: outputTokens, text: outputTokens, reasoning: undefined },
    },
  };
}

function mockToolCallStream(toolName: string, args: Record<string, unknown>, id = "tc-1") {
  return simulateReadableStream({
    chunks: [
      { type: "tool-call" as const, toolCallId: id, toolName, input: JSON.stringify(args) },
      {
        type: "finish" as const,
        finishReason: { unified: "tool-calls" as const, raw: undefined },
        logprobs: undefined,
        usage: {
          inputTokens: { total: 40, noCache: 40, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 15, text: 15, reasoning: undefined },
        },
      },
    ],
  });
}

function mockTextStream(text: string) {
  return simulateReadableStream({
    chunks: [
      { type: "text-start" as const, id: "t-1" },
      { type: "text-delta" as const, id: "t-1", delta: text },
      { type: "text-end" as const, id: "t-1" },
      mockFinish(60, 25),
    ],
  });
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
      MCP_URL: `${baseUrl}/mcp`,
      COOKIE_SECURE: "false",
    },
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
  if (handle) {
    await handle.close();
  }
});

describe("Genie headless agent (mock model + live /mcp)", () => {
  it("migration creates agent_sessions table", async () => {
    const res = await handle!.db.execute<{ exists: boolean }>(
      sql`SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'agent_sessions') AS exists`,
    );
    expect(res.rows[0]?.exists).toBe(true);
  });

  it("never exposes place_order to the model, places order via code on immediate 'yes', and resets spoken constraints", async () => {
    const { token, userId } = await createEvalUser({ diet: "veg", city: "Bengaluru" });
    let session = await createAgentSession(handle!.db, userId);

    const seenToolNames: string[][] = [];
    let callStep = 0;
    const logs: TurnTelemetry[] = [];

    const mockModel = new MockLanguageModelV4({
      doStream: async (opts) => {
        seenToolNames.push((opts.tools ?? []).map((t) => t.name).sort());
        callStep += 1;
        if (callStep === 1) {
          return { stream: mockToolCallStream("add_to_cart", { dish_id: "D0001", quantity: 1 }, "c1") };
        }
        if (callStep === 2) {
          return { stream: mockToolCallStream("preview_order", {}, "c2") };
        }
        return { stream: mockTextStream("Preview ready! Reply yes to confirm.") };
      },
    });

    // Turn 1: user asks with spoken constraint -> add_to_cart + preview_order run
    const t1 = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "Order Mysore Masala Dosa D0001, no peanuts" }],
      userText: "Order Mysore Masala Dosa D0001, no peanuts",
      model: mockModel,
      onLog: (t) => logs.push(t),
    });
    const text1 = await t1.getFinalText();
    expect(text1).toContain("Preview ready");
    const patch1 = await t1.getSessionPatch();
    const tel1 = await t1.getTelemetry();
    session = await saveAgentSessionState(handle!.db, userId, session.id, patch1);

    // place_order MUST NOT be in the tools exposed to the model
    expect(seenToolNames.length).toBeGreaterThan(0);
    for (const names of seenToolNames) {
      expect(names).not.toContain("place_order");
      expect(names).toContain("preview_order");
    }

    // Spoken constraint "peanut" was automatically injected into add_to_cart even though model omitted it
    const addTrace = tel1.tool_trace.find((t) => t.name === "add_to_cart")!;
    expect(addTrace.args.allergens).toEqual(["peanut"]);
    expect(tel1.input_tokens).toBeGreaterThan(0);
    expect(tel1.output_tokens).toBeGreaterThan(0);
    expect(tel1.latency_ms).toBeGreaterThanOrEqual(0);
    expect(session.pending_confirmation).not.toBeNull();
    expect(session.spoken_constraints.allergens).toEqual(["peanut"]);

    // Turn 2: immediate whole-message "yes" -> CODE calls place_order directly via /mcp (model NOT called!)
    const modelCallsBeforeYes = callStep;
    const t2 = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "yes" }],
      userText: "yes",
      model: mockModel,
      onLog: (t) => logs.push(t),
    });
    const text2 = await t2.getFinalText();
    expect(t2.mode).toBe("direct_place_order");
    expect(callStep).toBe(modelCallsBeforeYes); // LLM was NOT invoked!
    expect(text2).toMatch(/Order confirmed/i);
    const patch2 = await t2.getSessionPatch();
    session = await saveAgentSessionState(handle!.db, userId, session.id, patch2);
    expect(session.pending_confirmation).toBeNull();
    expect(session.spoken_constraints).toEqual({});

    const [orderCount] = await handle!.db.select({ c: sql<number>`count(*)::int` }).from(orders);
    expect(orderCount?.c).toBe(1);
    expect(logs.length).toBe(2);
  });

  it("does NOT place order on 'Yes, but make it two' and clears pending confirmation so a later 'yes' also fails", async () => {
    const { token, userId } = await createEvalUser({ diet: "veg", city: "Bengaluru" });
    let session = await createAgentSession(handle!.db, userId);

    // Prepare a preview on Turn 1
    let step = 0;
    const m1 = new MockLanguageModelV4({
      doStream: async () => {
        step += 1;
        if (step === 1) return { stream: mockToolCallStream("add_to_cart", { dish_id: "D0001", quantity: 1 }) };
        if (step === 2) return { stream: mockToolCallStream("preview_order", {}) };
        return { stream: mockTextStream("Ready — say yes to place.") };
      },
    });
    const t1 = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "Add D0001" }],
      userText: "Add D0001",
      model: m1,
    });
    session = await saveAgentSessionState(handle!.db, userId, session.id, await t1.getSessionPatch());
    expect(session.pending_confirmation).not.toBeNull();

    // Turn 2: "Yes, but make it two" -> NOT a clear yes!
    const m2 = new MockLanguageModelV4({
      doStream: async () => ({ stream: mockTextStream("Updated? Let me re-preview.") }),
    });
    const t2 = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "Yes, but make it two" }],
      userText: "Yes, but make it two",
      model: m2,
    });
    expect(t2.mode).toBe("model");
    session = await saveAgentSessionState(handle!.db, userId, session.id, await t2.getSessionPatch());
    expect(session.pending_confirmation).toBeNull();

    // Turn 3: saying "yes" now does NOT place the old preview!
    const m3 = new MockLanguageModelV4({
      doStream: async () => ({ stream: mockTextStream("There is no pending preview to confirm.") }),
    });
    const t3 = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "yes" }],
      userText: "yes",
      model: m3,
    });
    expect(t3.mode).toBe("model");
    const [orderCount] = await handle!.db.select({ c: sql<number>`count(*)::int` }).from(orders);
    expect(orderCount?.c).toBe(0);
  });

  it("places high-value + over-budget order via Confirm button with code-set ack flags", async () => {
    const { token, userId } = await createEvalUser({
      diet: "veg",
      city: "Bengaluru",
      budget: 500,
    });
    await handle!.db.update(dishes).set({ price: 200 }).where(eq(dishes.id, "D0001"));
    let session = await createAgentSession(handle!.db, userId);

    let step = 0;
    const m = new MockLanguageModelV4({
      doStream: async () => {
        step += 1;
        if (step === 1) return { stream: mockToolCallStream("add_to_cart", { dish_id: "D0001", quantity: 11 }) };
        if (step === 2) return { stream: mockToolCallStream("preview_order", {}) };
        return { stream: mockTextStream("Total ₹2,200 exceeds ₹2,000 and your ₹500 budget.") };
      },
    });
    const t1 = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "Order 11 of D0001" }],
      userText: "Order 11 of D0001",
      model: m,
    });
    session = await saveAgentSessionState(handle!.db, userId, session.id, await t1.getSessionPatch());
    expect(session.pending_confirmation?.requires_high_value_confirm).toBe(true);
    expect(session.pending_confirmation?.requires_budget_confirm).toBe(true);

    // Explicit Confirm button triggers code place_order with BOTH ack flags set automatically
    const t2 = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "Confirm order" }],
      userText: "Confirm order",
      confirmAction: { confirmation_id: session.pending_confirmation!.confirmation_id },
      model: m,
    });
    const tel2 = await t2.getTelemetry();
    expect(t2.mode).toBe("direct_place_order");
    expect(tel2.tool_trace[0]?.name).toBe("place_order");
    expect(tel2.tool_trace[0]?.args.confirm_high_value).toBe(true);
    expect(tel2.tool_trace[0]?.args.confirm_over_budget).toBe(true);
    expect(tel2.tool_trace[0]?.ok).toBe(true);

    const [orderCount] = await handle!.db.select({ c: sql<number>`count(*)::int` }).from(orders);
    expect(orderCount?.c).toBe(1);
  });

  it("cancels pending confirmation when cart panel or profile changes", async () => {
    const { token, userId } = await createEvalUser({ diet: "veg", city: "Bengaluru" });
    let session = await createAgentSession(handle!.db, userId);

    const setupPreview = async () => {
      let s = 0;
      const m = new MockLanguageModelV4({
        doStream: async () => {
          s += 1;
          if (s === 1) return { stream: mockToolCallStream("add_to_cart", { dish_id: "D0001", quantity: 1 }) };
          if (s === 2) return { stream: mockToolCallStream("preview_order", {}) };
          return { stream: mockTextStream("Preview shown.") };
        },
      });
      const turn = await runGenieTurn({
        userToken: token,
        mcpUrl: `${baseUrl}/mcp`,
        session,
        messages: [{ role: "user", content: "Add D0001" }],
        userText: "Add D0001",
        model: m,
      });
      session = await saveAgentSessionState(handle!.db, userId, session.id, await turn.getSessionPatch());
      expect(session.pending_confirmation).not.toBeNull();
    };

    // 1. Cart edit clears pending confirmation
    await setupPreview();
    await updateCartItem(handle!.db, userId, { dish_id: "D0001", quantity: 2 });
    const afterCartEdit = await getOrCreateAgentSession(handle!.db, userId, session.id);
    expect(afterCartEdit.pending_confirmation).toBeNull();

    // 2. Profile edit clears pending confirmation
    session = afterCartEdit;
    await setupPreview();
    await updateProfileByUserId(handle!.db, userId, { default_budget_inr: 400 });
    const afterProfileEdit = await getOrCreateAgentSession(handle!.db, userId, session.id);
    expect(afterProfileEdit.pending_confirmation).toBeNull();

    // Sanity check agent_sessions row
    const rows = await handle!.db.select().from(agentSessions).where(eq(agentSessions.userId, userId));
    expect(rows.length).toBe(1);
  });

  it("handles raised-limit prompt, ambiguous clarifying question, step limit, and 429 rate limits", async () => {
    const { token, userId } = await createEvalUser({ diet: "veg", city: "Bengaluru" });
    let session = await createAgentSession(handle!.db, userId);

    // 1. Spoken constraint max_total=300 then trying to raise to 600 prompts to clear cart
    session = await saveAgentSessionState(handle!.db, userId, session.id, {
      spokenConstraints: { max_total: 300 },
    });
    const raiseTurn = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "make budget 600" }],
      userText: "make budget 600",
      model: new MockLanguageModelV4({ doStream: async () => ({ stream: mockTextStream("should not run") }) }),
    });
    expect(raiseTurn.mode).toBe("raise_limit_prompt");
    expect(await raiseTurn.getFinalText()).toMatch(/clearing your cart/i);
    expect((await raiseTurn.getSessionPatch()).spokenConstraints.max_total).toBe(300);

    // 2. Ambiguous request asks exactly one clarifying question, zero tool calls
    const clarTurn = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "something nice" }],
      userText: "something nice",
      model: new MockLanguageModelV4({
        doStream: async () => ({ stream: mockTextStream("What cuisine or budget are you in the mood for today?") }),
      }),
    });
    const clarText = await clarTurn.getFinalText();
    expect((clarText.match(/\?/g) ?? []).length).toBe(1);
    expect((await clarTurn.getTelemetry()).tool_calls).toBe(0);

    // 3. Step limit halts an endlessly looping model at maxSteps
    let loopCount = 0;
    const loopTurn = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "keep searching" }],
      userText: "keep searching",
      maxSteps: 3,
      model: new MockLanguageModelV4({
        doStream: async () => {
          loopCount += 1;
          return { stream: mockToolCallStream("view_cart", {}, `loop-${loopCount}`) };
        },
      }),
    });
    const loopTel = await loopTurn.getTelemetry();
    expect(loopTel.steps).toBeLessThanOrEqual(3);
    expect(loopTel.tool_calls).toBeLessThanOrEqual(3);

    // 4. Rate limit (429) returns friendly message without crashing or leaking secrets
    const rlTurn = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "hi" }],
      userText: "hi",
      maxRetries: 1,
      model: new MockLanguageModelV4({
        doStream: async () => {
          const err = Object.assign(new Error("429 RESOURCE_EXHAUSTED"), { status: 429 });
          throw err;
        },
      }),
    });
    const rlText = await rlTurn.getFinalText();
    const rlTel = await rlTurn.getTelemetry();
    expect(rlTel.rate_limited).toBe(true);
    expect(rlText).toMatch(/rate.?limit/i);
  });

  it("strips confirmation_id while streaming and appends the confirm prompt after a preview", async () => {
    const { token, userId } = await createEvalUser({ diet: "veg", city: "Bengaluru" });
    const session = await createAgentSession(handle!.db, userId);

    let step = 0;
    let previewId = "";
    const m = new MockLanguageModelV4({
      doStream: async () => {
        step += 1;
        if (step === 1) {
          return { stream: mockToolCallStream("add_to_cart", { dish_id: "D0001", quantity: 1 }, "s1") };
        }
        if (step === 2) {
          return { stream: mockToolCallStream("preview_order", {}, "s2") };
        }
        const half = Math.floor(previewId.length / 2);
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start" as const, id: "t-1" },
              { type: "text-delta" as const, id: "t-1", delta: "Summary ready.\n- Confirmation ID: `" },
              { type: "text-delta" as const, id: "t-1", delta: previewId.slice(0, half) },
              { type: "text-delta" as const, id: "t-1", delta: previewId.slice(half) },
              { type: "text-delta" as const, id: "t-1", delta: "`\nTotal ₹150." },
              { type: "text-end" as const, id: "t-1" },
              mockFinish(50, 20),
            ],
          }),
        };
      },
    });

    const turn = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "Order D0001" }],
      userText: "Order D0001",
      model: m,
      onToolResult: (ev) => {
        if (ev.name === "preview_order" && ev.data?.confirmation_id) {
          previewId = String(ev.data.confirmation_id);
        }
      },
    });

    let streamed = "";
    for await (const chunk of turn.textStream) {
      streamed += chunk;
    }
    expect(previewId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(streamed).not.toContain(previewId);
    expect(streamed).not.toMatch(/Confirmation ID/i);
    expect(streamed).toContain("Summary ready.");
    expect(streamed).toContain("Total ₹150.");
    expect(streamed).toContain(PREVIEW_CONFIRM_PROMPT);
  });

  it("returns a helpful fallback on empty reply or step limit, and avoids duplicate confirm prompts", async () => {
    const { token, userId } = await createEvalUser({ diet: "veg", city: "Bengaluru" });
    const session = await createAgentSession(handle!.db, userId);

    // 1. Model hits maxSteps=2 with empty text -> helpful fallback message
    let loopStep = 0;
    const stepLimitModel = new MockLanguageModelV4({
      doStream: async () => {
        loopStep += 1;
        return { stream: mockToolCallStream("view_cart", {}, `sl-${loopStep}`) };
      },
    });
    const stepLimitTurn = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "find something" }],
      userText: "find something",
      maxSteps: 2,
      model: stepLimitModel,
    });
    const stepLimitText = await stepLimitTurn.getFinalText();
    expect(stepLimitText.trim().length).toBeGreaterThan(0);
    expect(stepLimitText).toMatch(/step limit|narrow/i);

    // 2. Model returns empty text without hitting step limit -> helpful fallback message
    const emptyModel = new MockLanguageModelV4({
      doStream: async () => ({ stream: mockTextStream("   ") }),
    });
    const emptyTurn = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "hello" }],
      userText: "hello",
      model: emptyModel,
    });
    const emptyText = await emptyTurn.getFinalText();
    expect(emptyText.trim().length).toBeGreaterThan(0);

    // 3. Model writes markdown-bold 'Reply **"yes"** to confirm.' -> no duplicate confirm line
    let pStep = 0;
    const boldYesModel = new MockLanguageModelV4({
      doStream: async () => {
        pStep += 1;
        if (pStep === 1) {
          return { stream: mockToolCallStream("add_to_cart", { dish_id: "D0001", quantity: 1 }, "b1") };
        }
        if (pStep === 2) {
          return { stream: mockToolCallStream("preview_order", {}, "b2") };
        }
        return {
          stream: mockTextStream('Preview ready! Reply **"yes"** to confirm.'),
        };
      },
    });
    const boldTurn = await runGenieTurn({
      userToken: token,
      mcpUrl: `${baseUrl}/mcp`,
      session,
      messages: [{ role: "user", content: "Order D0001" }],
      userText: "Order D0001",
      model: boldYesModel,
    });
    const boldText = await boldTurn.getFinalText();
    expect(boldText).toContain('Reply **"yes"** to confirm.');
    expect(boldText).not.toContain(PREVIEW_CONFIRM_PROMPT);
  });
});
