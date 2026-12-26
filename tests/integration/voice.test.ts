import path from "node:path";
import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POST as transcribePOST } from "@/app/api/voice/transcribe/route";
import { createEvalUserAndToken } from "@/core/users";
import { seedCatalog } from "@/scripts/seed";
import { openTestDb, type TestDbHandle } from "../helpers/testDb";

let handle: TestDbHandle | undefined;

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
  await handle.db.execute(
    sql`TRUNCATE TABLE agent_sessions, order_items, orders, confirmations, cart_items, carts, tokens, profiles, users RESTART IDENTITY CASCADE`,
  );
  await seedCatalog(handle.db);
});

afterAll(async () => {
  if (handle) await handle.close();
});

describe("voice transcribe route auth and validation", () => {
  it("requires auth and rejects missing, empty, or unsupported audio", async () => {
    const unauth = await transcribePOST(
      new Request("http://localhost/api/voice/transcribe", { method: "POST" }),
    );
    expect(unauth.status).toBe(401);

    const { token } = await createEvalUserAndToken(handle!.db, {
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
    });

    const emptyForm = new FormData();
    const missingRes = await transcribePOST(
      new Request("http://localhost/api/voice/transcribe", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: emptyForm,
      }),
    );
    expect(missingRes.status).toBe(400);
    expect((await missingRes.json()).error.code).toBe("EMPTY_AUDIO");

    const zeroBlobForm = new FormData();
    zeroBlobForm.append("audio", new Blob([], { type: "audio/webm" }), "empty.webm");
    const zeroRes = await transcribePOST(
      new Request("http://localhost/api/voice/transcribe", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: zeroBlobForm,
      }),
    );
    expect(zeroRes.status).toBe(400);
    expect((await zeroRes.json()).error.code).toBe("EMPTY_AUDIO");

    const badMimeForm = new FormData();
    badMimeForm.append("audio", new Blob(["hello"], { type: "text/plain" }), "bad.txt");
    const badMimeRes = await transcribePOST(
      new Request("http://localhost/api/voice/transcribe", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: badMimeForm,
      }),
    );
    expect(badMimeRes.status).toBe(400);
    expect((await badMimeRes.json()).error.code).toBe("UNSUPPORTED_AUDIO_FORMAT");
  });
});
