import { closeDb, createDb, type Database } from "@/db";
import type { Pool } from "pg";

function parseDbTarget(rawUrl: string): { host: string; port: string; dbName: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Refusing to run tests: invalid Postgres URL (value redacted).");
  }
  const dbName = parsed.pathname.replace(/^\/+/, "");
  const port = parsed.port || "5432";
  return { host: parsed.hostname.toLowerCase(), port, dbName };
}

/**
 * Hard guardrail: integration tests MUST run against a dedicated test database
 * and refuse to run against DATABASE_URL or any non-test database name.
 */
export function getSafeTestDatabaseUrl(): string {
  const testUrl = process.env.TEST_DATABASE_URL?.trim();
  if (!testUrl) {
    throw new Error(
      "Refusing to run integration tests: TEST_DATABASE_URL is not set. Point it at a dedicated test database (e.g. postgresql://twiggy_test:twiggy_test_password@localhost:5433/twiggy_test).",
    );
  }

  const testTarget = parseDbTarget(testUrl);
  if (!testTarget.dbName || !/(^|[_-])test$/i.test(testTarget.dbName)) {
    throw new Error(
      `Refusing to run integration tests: database name "${testTarget.dbName}" does not end with "test" (e.g. twiggy_test).`,
    );
  }

  const devUrl = process.env.DATABASE_URL?.trim();
  if (devUrl) {
    const devTarget = parseDbTarget(devUrl);
    if (
      testUrl === devUrl ||
      (testTarget.host === devTarget.host &&
        testTarget.port === devTarget.port &&
        testTarget.dbName === devTarget.dbName)
    ) {
      throw new Error(
        `Refusing to run integration tests: TEST_DATABASE_URL points to the same database as DATABASE_URL (${devTarget.host}:${devTarget.port}/${devTarget.dbName}).`,
      );
    }
  }

  return testUrl;
}

export interface TestDbHandle {
  url: string;
  pool: Pool;
  db: Database;
  close: () => Promise<void>;
}

export function openTestDb(): TestDbHandle {
  const url = getSafeTestDatabaseUrl();
  const { pool, db } = createDb(url);
  return {
    url,
    pool,
    db,
    close: async () => {
      await closeDb();
      await pool.end();
    },
  };
}
