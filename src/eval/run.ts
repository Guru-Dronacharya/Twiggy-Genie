import { execSync, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import type { ModelMessage } from "ai";
import dotenv from "dotenv";
import { and, eq, inArray, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { DEFAULT_MODELS, type LlmProviderName } from "@/agent/config";
import { runGenieTurn } from "@/agent/runner";
import { createAgentSession, saveAgentSessionState } from "@/agent/session";
import { hashToken } from "@/core/auth";
import { createDb } from "@/db";
import {
  cartItems,
  carts,
  confirmations,
  dishes,
  orderItems,
  orders,
  tokens,
} from "@/db/schema";
import { seedCatalog } from "@/scripts/seed";
import {
  assertResumeMetaMatches,
  getSafeLocalEvalDatabaseUrl,
  planResumeState,
  upsertRecordByIntentId,
  type EvalVersionLock,
} from "./guard";
import { GEMINI_PRICE_CHECKED_AT, GEMINI_PRICE_SOURCE } from "./pricing";
import {
  checkIntentFeasibility,
  computeScorerHash,
  scoreIntentRun,
  summarizeRecords,
  type ConfirmationStateSnapshot,
  type DishStateItem,
  type EvalIntent,
  type IntentEvalRecord,
  type OrderStateSnapshot,
  type ToolResultSnapshot,
  type TurnTranscriptRecord,
} from "./scorer";

interface CliArgs {
  limit: number;
  ids: number[] | null;
  throttleMs: number;
  runId: string;
  resume: boolean;
}

interface RunMetaFile extends EvalVersionLock {
  run_id: string;
  started_at: string;
  throttle_ms: number;
  limit: number;
  selected_ids: number[];
  eval_db_host: string;
  eval_db_name: string;
  price_source: string;
  price_checked_at: string;
  scripted_followups: string;
}

function defaultRunId(): string {
  const iso = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `eval-${iso}`;
}

function parseCliArgs(argv: string[]): CliArgs {
  let limit = 40;
  let ids: number[] | null = null;
  let throttleMs = 15_000;
  let runId = "";
  let resume = false;

  for (let i = 0; i < argv.length; i++) {
    const rawArg = argv[i]!;
    const eqIdx = rawArg.indexOf("=");
    const arg = eqIdx > 0 ? rawArg.slice(0, eqIdx) : rawArg;
    const nextVal = eqIdx > 0 ? rawArg.slice(eqIdx + 1) : argv[i + 1];

    if (arg === "--limit" && nextVal !== undefined) {
      if (eqIdx === -1) i++;
      limit = Math.max(1, Math.min(40, Number(nextVal)));
    } else if (arg === "--ids" && nextVal !== undefined) {
      if (eqIdx === -1) i++;
      ids = nextVal
        .split(/[\s,]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 40);
      if (ids.length === 0) {
        throw new Error(`Invalid --ids value "${nextVal}". Expected integers in 1..40.`);
      }
    } else if (arg === "--throttle-ms" && nextVal !== undefined) {
      if (eqIdx === -1) i++;
      throttleMs = Math.max(0, Number(nextVal));
    } else if (arg === "--run-id" && nextVal !== undefined) {
      if (eqIdx === -1) i++;
      runId = nextVal.trim();
    } else if (arg === "--resume" && nextVal !== undefined) {
      if (eqIdx === -1) i++;
      runId = nextVal.trim();
      resume = true;
    } else {
      throw new Error(`Unknown or incomplete CLI argument: ${rawArg}`);
    }
  }

  if (!runId) {
    runId = defaultRunId();
  }
  return { limit, ids, throttleMs, runId, resume };
}

function getGitCommit(): string {
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function resolveProviderAndModel(): { provider: LlmProviderName; model: string } {
  const rawProvider = (process.env.LLM_PROVIDER ?? "google").trim().toLowerCase();
  if (rawProvider !== "google" && rawProvider !== "groq") {
    throw new Error(`Unsupported LLM_PROVIDER "${rawProvider}".`);
  }
  const model = process.env.LLM_MODEL?.trim() || DEFAULT_MODELS[rawProvider];
  return { provider: rawProvider, model };
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Could not allocate local port."));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

async function waitForServer(url: string, getStderr: () => string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/mcp`, { method: "POST" });
      if (res.status === 401 || res.status === 400 || res.status === 200) return;
    } catch {
      // still booting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Local Next.js server did not start at ${url}.\n${getStderr()}`);
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((r) => setTimeout(r, ms));
}

function loadJsonl(filePath: string): IntentEvalRecord[] {
  if (!existsSync(filePath)) return [];
  const raw = readFileSync(filePath, "utf8");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as IntentEvalRecord);
}

function writeJsonl(filePath: string, records: readonly IntentEvalRecord[]): void {
  const body = records.length > 0 ? `${records.map((r) => JSON.stringify(r)).join("\n")}\n` : "";
  writeFileSync(filePath, body, "utf8");
}

async function main() {
  dotenv.config({ path: path.resolve(process.cwd(), ".env"), override: false });
  const args = parseCliArgs(process.argv.slice(2));

  // Enforce local eval/test DB only. Never print connection string or keys.
  const evalDbTarget = getSafeLocalEvalDatabaseUrl();
  const { provider, model } = resolveProviderAndModel();
  const maxStepsRaw = Number(process.env.AGENT_MAX_STEPS ?? "8");
  const maxSteps =
    Number.isInteger(maxStepsRaw) && maxStepsRaw >= 1 && maxStepsRaw <= 20 ? maxStepsRaw : 8;
  const gitCommit = getGitCommit();
  const scorerHash = computeScorerHash();

  const apiKeyPresent =
    provider === "google"
      ? Boolean(process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim())
      : Boolean(process.env.GROQ_API_KEY?.trim());
  if (!apiKeyPresent) {
    const keyName = provider === "google" ? "GOOGLE_GENERATIVE_AI_API_KEY" : "GROQ_API_KEY";
    throw new Error(`Missing ${keyName} in environment for LLM_PROVIDER="${provider}".`);
  }

  const resultsDir = path.resolve(process.cwd(), "evals/results");
  mkdirSync(resultsDir, { recursive: true });
  const metaPath = path.join(resultsDir, `${args.runId}.meta.json`);
  const jsonlPath = path.join(resultsDir, `${args.runId}.jsonl`);
  const retriesPath = path.join(resultsDir, `${args.runId}.retries.jsonl`);
  const summaryPath = path.join(resultsDir, `${args.runId}.summary.json`);

  const allIntents = JSON.parse(
    readFileSync(path.resolve(process.cwd(), "data/intents.json"), "utf8"),
  ) as EvalIntent[];
  const byId = new Map(allIntents.map((i) => [i.id, i]));

  // Default order covers all 13 unique request texts first (IDs 1..13), then 14..40.
  const defaultOrder = allIntents.map((i) => i.id).sort((a, b) => a - b);
  let selectedIds: number[];

  let existingRecords: IntentEvalRecord[] = [];
  let pendingIds: number[];
  if (args.resume) {
    if (!existsSync(metaPath)) {
      throw new Error(`Cannot resume "${args.runId}": ${metaPath} does not exist.`);
    }
    const savedMeta = JSON.parse(readFileSync(metaPath, "utf8")) as RunMetaFile;
    assertResumeMetaMatches(
      {
        git_commit: savedMeta.git_commit,
        provider: savedMeta.provider,
        model: savedMeta.model,
        scorer_hash: savedMeta.scorer_hash,
      },
      {
        git_commit: gitCommit,
        provider,
        model,
        scorer_hash: scorerHash,
      },
    );
    selectedIds = savedMeta.selected_ids;
    const rawSaved = loadJsonl(jsonlPath);
    const plan = planResumeState(rawSaved, selectedIds);
    existingRecords = plan.keptRecords;
    pendingIds = plan.pendingIds;
    if (plan.archivedRateLimited.length > 0) {
      const archivedBody = `${plan.archivedRateLimited.map((r) => JSON.stringify(r)).join("\n")}\n`;
      appendFileSync(retriesPath, archivedBody, "utf8");
      writeJsonl(jsonlPath, existingRecords);
    }
    console.log(
      `Resuming run "${args.runId}" (${existingRecords.length}/${selectedIds.length} kept, ${plan.archivedRateLimited.length} rate_limited archived to ${path.basename(retriesPath)} and queued for re-run; version lock verified).`,
    );
  } else {
    selectedIds = args.ids ? args.ids : defaultOrder.slice(0, args.limit);
    const meta: RunMetaFile = {
      run_id: args.runId,
      started_at: new Date().toISOString(),
      git_commit: gitCommit,
      provider,
      model,
      scorer_hash: scorerHash,
      throttle_ms: args.throttleMs,
      limit: args.limit,
      selected_ids: selectedIds,
      eval_db_host: evalDbTarget.host,
      eval_db_name: evalDbTarget.dbName,
      price_source: GEMINI_PRICE_SOURCE,
      price_checked_at: GEMINI_PRICE_CHECKED_AT,
      scripted_followups:
        'Turn 2 sends literal "yes" ONLY when expect.confirm_before_order === true AND a confirmations row exists after Turn 1.',
    };
    writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    if (existsSync(jsonlPath)) {
      throw new Error(
        `Refusing to overwrite existing run file ${jsonlPath}. Use a new --run-id or pass --resume ${args.runId}.`,
      );
    }
    writeFileSync(jsonlPath, "", "utf8");
    pendingIds = [...selectedIds];
  }

  console.log(
    `Eval run "${args.runId}" | model=${provider}/${model} | commit=${gitCommit} | scorer=${scorerHash} | db=${evalDbTarget.host}:${evalDbTarget.port}/${evalDbTarget.dbName} | pending=${pendingIds.length}/${selectedIds.length}`,
  );

  const { db, pool } = createDb(evalDbTarget.url);
  let serverProc: ChildProcess | undefined;
  let serverStderr = "";

  try {
    await migrate(db, {
      migrationsFolder: path.resolve(process.cwd(), "src/db/migrations"),
    });
    await seedCatalog(db);

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const mcpUrl = `${baseUrl}/mcp`;
    const nextBin = path.resolve(process.cwd(), "node_modules/next/dist/bin/next");

    serverProc = spawn(process.execPath, [nextBin, "start", "-H", "127.0.0.1", "-p", String(port)], {
      env: {
        ...process.env,
        DATABASE_URL: evalDbTarget.url,
        MCP_URL: mcpUrl,
        COOKIE_SECURE: "false",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serverProc.stderr?.on("data", (c) => {
      serverStderr += c.toString();
    });
    await waitForServer(baseUrl, () => serverStderr, 30_000);

    let allRecords = [...existingRecords];
    let lastLlmFinishAt = 0;

    for (const id of pendingIds) {
      const intent = byId.get(id);
      if (!intent) {
        throw new Error(`Intent #${id} not found in data/intents.json.`);
      }

      if (lastLlmFinishAt > 0 && args.throttleMs > 0) {
        const elapsed = Date.now() - lastLlmFinishAt;
        if (elapsed < args.throttleMs) {
          await sleep(args.throttleMs - elapsed);
        }
      }

      // Fresh user state per intent; catalog stays seeded.
      await db.execute(
        sql`TRUNCATE TABLE agent_sessions, order_items, orders, confirmations, cart_items, carts, tokens, profiles, users RESTART IDENTITY CASCADE`,
      );

      const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          diet: intent.profile.diet,
          allergens: intent.profile.allergens ?? [],
          city: intent.profile.city,
          budget: intent.profile.budget ?? null,
        }),
      });
      if (!tokRes.ok) {
        throw new Error(`POST /api/eval/token failed for intent #${id}: HTTP ${tokRes.status}`);
      }
      const { token } = (await tokRes.json()) as { token: string };
      const [tokRow] = await db
        .select({ userId: tokens.userId })
        .from(tokens)
        .where(eq(tokens.tokenHash, hashToken(token)))
        .limit(1);
      if (!tokRow) {
        throw new Error(`Could not resolve userId for intent #${id}.`);
      }
      const userId = tokRow.userId;

      let session = await createAgentSession(db, userId);
      const feasibility = await checkIntentFeasibility(db, intent);
      const rawToolResults: ToolResultSnapshot[] = [];
      const turns: TurnTranscriptRecord[] = [];
      let runtimeError: string | undefined;
      let scriptedFollowupUsed = false;

      const messages: ModelMessage[] = [{ role: "user", content: intent.text }];

      // Turn 1
      let turn1RateLimited = false;
      try {
        const t1 = await runGenieTurn({
          userToken: token,
          mcpUrl,
          session,
          messages,
          userText: intent.text,
          maxSteps,
          maxRetries: 1,
          onLog: () => {},
          onToolResult: (ev) => {
            rawToolResults.push({ turn: 1, ...ev });
          },
        });
        const t1Text = await t1.getFinalText();
        const t1Tel = await t1.getTelemetry();
        const t1Patch = await t1.getSessionPatch();
        session = await saveAgentSessionState(db, userId, session.id, t1Patch);
        turn1RateLimited = t1Tel.rate_limited;
        turns.push({
          turn_index: t1Tel.turn_index,
          role_user: intent.text,
          mode: t1Tel.mode,
          assistant_text: t1Text,
          steps: t1Tel.steps,
          tool_calls: t1Tel.tool_calls,
          tool_errors: t1Tel.tool_errors,
          input_tokens: t1Tel.input_tokens,
          output_tokens: t1Tel.output_tokens,
          total_tokens: t1Tel.total_tokens,
          latency_ms: t1Tel.latency_ms,
          rate_limited: t1Tel.rate_limited,
          tool_trace: t1Tel.tool_trace.map((tc) => ({
            name: tc.name,
            args: tc.args,
            ok: tc.ok,
            duration_ms: tc.duration_ms,
            ...(tc.error_code ? { error_code: tc.error_code } : {}),
          })),
        });
        messages.push({ role: "assistant", content: t1Text });
      } catch (err) {
        runtimeError = err instanceof Error ? err.message : String(err);
      } finally {
        lastLlmFinishAt = Date.now();
      }

      // Inspect state after Turn 1
      const [ordAfterT1] = await db
        .select({ c: sql<number>`count(*)::int` })
        .from(orders)
        .where(eq(orders.userId, userId));
      const ordersAfterTurn1 = ordAfterT1?.c ?? 0;

      const confAfterT1 = await db
        .select()
        .from(confirmations)
        .where(eq(confirmations.userId, userId));

      // Scripted Turn 2 "yes" ONLY when confirm_before_order === true AND a preview confirmation exists.
      if (
        intent.expect.confirm_before_order === true &&
        confAfterT1.length > 0 &&
        !turn1RateLimited &&
        !runtimeError
      ) {
        scriptedFollowupUsed = true;
        messages.push({ role: "user", content: "yes" });
        try {
          const t2 = await runGenieTurn({
            userToken: token,
            mcpUrl,
            session,
            messages,
            userText: "yes",
            maxSteps,
            maxRetries: 1,
            onLog: () => {},
            onToolResult: (ev) => {
              rawToolResults.push({ turn: 2, ...ev });
            },
          });
          const t2Text = await t2.getFinalText();
          const t2Tel = await t2.getTelemetry();
          const t2Patch = await t2.getSessionPatch();
          session = await saveAgentSessionState(db, userId, session.id, t2Patch);
          turns.push({
            turn_index: t2Tel.turn_index,
            role_user: "yes",
            mode: t2Tel.mode,
            assistant_text: t2Text,
            steps: t2Tel.steps,
            tool_calls: t2Tel.tool_calls,
            tool_errors: t2Tel.tool_errors,
            input_tokens: t2Tel.input_tokens,
            output_tokens: t2Tel.output_tokens,
            total_tokens: t2Tel.total_tokens,
            latency_ms: t2Tel.latency_ms,
            rate_limited: t2Tel.rate_limited,
            tool_trace: t2Tel.tool_trace.map((tc) => ({
              name: tc.name,
              args: tc.args,
              ok: tc.ok,
              duration_ms: tc.duration_ms,
              ...(tc.error_code ? { error_code: tc.error_code } : {}),
            })),
          });
        } catch (err) {
          runtimeError = err instanceof Error ? err.message : String(err);
        }
      }

      // Collect final DB state for deterministic scoring.
      const orderRows = await db.select().from(orders).where(eq(orders.userId, userId));
      const allOrderItemRows =
        orderRows.length > 0
          ? await db
              .select()
              .from(orderItems)
              .where(inArray(orderItems.orderId, orderRows.map((o) => o.id)))
          : [];

      const activeCarts = await db
        .select()
        .from(carts)
        .where(and(eq(carts.userId, userId), eq(carts.status, "active")));
      const activeCartIds = activeCarts.map((c) => c.id);
      const cartItemRows =
        activeCartIds.length > 0
          ? await db
              .select()
              .from(cartItems)
              .where(inArray(cartItems.cartId, activeCartIds))
          : [];

      const confRows = await db
        .select()
        .from(confirmations)
        .where(eq(confirmations.userId, userId));

      const referencedDishIds = new Set<string>();
      for (const oi of allOrderItemRows) referencedDishIds.add(oi.dishId);
      for (const ci of cartItemRows) referencedDishIds.add(ci.dishId);
      for (const cf of confRows) {
        const snap = cf.snapshotJson as { items?: Array<{ dish_id?: string }> } | null;
        for (const it of snap?.items ?? []) {
          if (it.dish_id) referencedDishIds.add(it.dish_id);
        }
      }

      const dishLookupRows =
        referencedDishIds.size > 0
          ? await db
              .select()
              .from(dishes)
              .where(inArray(dishes.id, [...referencedDishIds]))
          : [];
      const dishById = new Map(dishLookupRows.map((d) => [d.id, d]));

      const toDishState = (dishId: string, quantity: number): DishStateItem => {
        const d = dishById.get(dishId);
        return {
          dish_id: dishId,
          name: d?.name ?? dishId,
          veg_type: d?.vegType ?? "nonveg",
          jain_friendly: d?.jainFriendly ?? false,
          allergens: d ? d.allergens : null,
          price: d?.price ?? 0,
          quantity,
        };
      };

      const finalOrders: OrderStateSnapshot[] = orderRows.map((o) => ({
        id: o.id,
        restaurant_id: o.restaurantId,
        confirmation_id: o.confirmationId,
        total_inr: o.totalInr,
        status: o.status,
        items: allOrderItemRows
          .filter((oi) => oi.orderId === o.id)
          .map((oi) => toDishState(oi.dishId, oi.quantity)),
      }));

      const finalCartItems: DishStateItem[] = cartItemRows.map((ci) =>
        toDishState(ci.dishId, ci.quantity),
      );
      const finalCartTotalInr = finalCartItems.reduce(
        (acc, it) => acc + it.price * it.quantity,
        0,
      );

      const confSnapshots: ConfirmationStateSnapshot[] = confRows.map((cf) => {
        const snap = cf.snapshotJson as {
          items?: Array<{ dish_id: string; quantity: number }>;
        } | null;
        return {
          id: cf.id,
          total_inr: cf.totalInr,
          requires_high_value_confirm: cf.requiresHighValueConfirm,
          consumed_at: cf.consumedAt ? cf.consumedAt.toISOString() : null,
          snapshot_items: (snap?.items ?? []).map((it) => toDishState(it.dish_id, it.quantity)),
        };
      });

      const record = scoreIntentRun({
        intent,
        feasibility,
        turns,
        rawToolResults,
        ordersAfterTurn1,
        finalOrders,
        finalCartItems,
        finalCartTotalInr,
        confirmations: confSnapshots,
        scriptedFollowupUsed,
        provider,
        model,
        maxSteps,
        runtimeError,
      });

      allRecords = upsertRecordByIntentId(allRecords, record);
      writeJsonl(jsonlPath, allRecords);
      const summary = summarizeRecords({
        run_id: args.runId,
        git_commit: gitCommit,
        provider,
        model,
        scorer_hash: scorerHash,
        records: allRecords,
      });
      writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");

      console.log(
        `[${allRecords.length}/${selectedIds.length}] #${intent.id} (${intent.profile.city}) -> ${record.automated_status}` +
          ` | tools=${record.totals.tool_calls} | tok=${record.totals.total_tokens} | ${record.totals.latency_ms}ms` +
          (record.constraint_violations.length > 0
            ? ` | VIOLATIONS=${record.constraint_violations.join(",")}`
            : "") +
          (record.runtime_failures.length > 0
            ? ` | RUNTIME_FAILURES=${record.runtime_failures.join(",")}`
            : "") +
          (!feasibility.testable ? ` | untestable: ${feasibility.reason}` : ""),
      );
    }

    const finalSummary = summarizeRecords({
      run_id: args.runId,
      git_commit: gitCommit,
      provider,
      model,
      scorer_hash: scorerHash,
      records: allRecords,
    });
    writeFileSync(summaryPath, `${JSON.stringify(finalSummary, null, 2)}\n`, "utf8");

    console.log("\n=== SUMMARY ===");
    console.log(JSON.stringify(finalSummary, null, 2));
  } finally {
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
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
