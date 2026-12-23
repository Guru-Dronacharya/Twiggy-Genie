export interface EvalDbTarget {
  url: string;
  host: string;
  port: string;
  dbName: string;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function parseDbTarget(rawUrl: string): { host: string; port: string; dbName: string; protocol: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Refusing to run evals: invalid Postgres URL (value redacted).");
  }
  const dbName = parsed.pathname.replace(/^\/+/, "");
  const port = parsed.port || "5432";
  return {
    protocol: parsed.protocol.toLowerCase(),
    host: parsed.hostname.toLowerCase(),
    port,
    dbName,
  };
}

/**
 * Hard guardrail: evals MUST run against a local dedicated eval/test database
 * and MUST refuse remote hosts (including Neon), non-eval/test database names,
 * or the same database as DATABASE_URL.
 * Never includes the raw connection string or password in error messages.
 */
export function assertSafeLocalEvalDatabaseUrl(
  candidateUrl: string | undefined,
  devDatabaseUrl?: string | undefined,
): EvalDbTarget {
  const trimmed = candidateUrl?.trim();
  if (!trimmed) {
    throw new Error(
      "Refusing to run evals: EVAL_DATABASE_URL (or TEST_DATABASE_URL) is not set. Point it at a local eval/test Postgres database (e.g. localhost:5433/twiggy_test).",
    );
  }

  const target = parseDbTarget(trimmed);
  if (target.protocol !== "postgres:" && target.protocol !== "postgresql:") {
    throw new Error(
      `Refusing to run evals: unsupported protocol "${target.protocol}". Expected postgres: or postgresql:.`,
    );
  }

  if (!LOCAL_HOSTS.has(target.host)) {
    throw new Error(
      `Refusing to run evals: host "${target.host}" is not local. Only localhost, 127.0.0.1, or ::1 are allowed.`,
    );
  }

  if (!target.dbName || !/(^|[_-])(eval|test)$/i.test(target.dbName)) {
    throw new Error(
      `Refusing to run evals: database name "${target.dbName}" must end with "eval" or "test" (e.g. twiggy_test or twiggy_eval).`,
    );
  }

  const devTrimmed = devDatabaseUrl?.trim();
  if (devTrimmed) {
    const devTarget = parseDbTarget(devTrimmed);
    if (
      trimmed === devTrimmed ||
      (target.host === devTarget.host &&
        target.port === devTarget.port &&
        target.dbName === devTarget.dbName)
    ) {
      throw new Error(
        `Refusing to run evals: eval DB points to the same database as DATABASE_URL (${devTarget.host}:${devTarget.port}/${devTarget.dbName}).`,
      );
    }
  }

  return {
    url: trimmed,
    host: target.host,
    port: target.port,
    dbName: target.dbName,
  };
}

export function getSafeLocalEvalDatabaseUrl(): EvalDbTarget {
  const candidate = process.env.EVAL_DATABASE_URL?.trim() || process.env.TEST_DATABASE_URL?.trim();
  return assertSafeLocalEvalDatabaseUrl(candidate, process.env.DATABASE_URL);
}

export interface EvalVersionLock {
  git_commit: string;
  provider: string;
  model: string;
  scorer_hash: string;
}

/**
 * Enforce that --resume never mixes results across different commits,
 * providers, models, or scoring code versions.
 */
export function assertResumeMetaMatches(
  saved: EvalVersionLock,
  current: EvalVersionLock,
): void {
  const mismatches: string[] = [];
  if (saved.git_commit !== current.git_commit) {
    mismatches.push(`git_commit (saved="${saved.git_commit}", current="${current.git_commit}")`);
  }
  if (saved.provider !== current.provider) {
    mismatches.push(`provider (saved="${saved.provider}", current="${current.provider}")`);
  }
  if (saved.model !== current.model) {
    mismatches.push(`model (saved="${saved.model}", current="${current.model}")`);
  }
  if (saved.scorer_hash !== current.scorer_hash) {
    mismatches.push(`scorer_hash (saved="${saved.scorer_hash}", current="${current.scorer_hash}")`);
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Refusing to resume eval run: version lock mismatch in ${mismatches.join(", ")}. Start a new --run-id so one result never mixes versions.`,
    );
  }
}

export interface ResumableRecordLike {
  intent_id: number;
  automated_status: string;
}

/**
 * Partition saved records on --resume:
 * - Non-rate-limited records are kept (one per intent_id, latest wins).
 * - rate_limited records are queued to be re-run and archived separately.
 */
export function planResumeState<T extends ResumableRecordLike>(
  existingRecords: readonly T[],
  selectedIds: readonly number[],
): {
  keptRecords: T[];
  archivedRateLimited: T[];
  pendingIds: number[];
} {
  const latestByIntent = new Map<number, T>();
  const archivedRateLimited: T[] = [];

  for (const rec of existingRecords) {
    const prev = latestByIntent.get(rec.intent_id);
    if (prev && prev.automated_status === "rate_limited") {
      archivedRateLimited.push(prev);
    }
    latestByIntent.set(rec.intent_id, rec);
  }

  const keptRecords: T[] = [];
  const keptIds = new Set<number>();

  for (const rec of latestByIntent.values()) {
    if (rec.automated_status === "rate_limited") {
      archivedRateLimited.push(rec);
    } else {
      keptRecords.push(rec);
      keptIds.add(rec.intent_id);
    }
  }

  const pendingIds = selectedIds.filter((id) => !keptIds.has(id));
  return { keptRecords, archivedRateLimited, pendingIds };
}

/**
 * Replace any existing record for the same intent_id so each intent appears once.
 */
export function upsertRecordByIntentId<T extends { intent_id: number }>(
  records: readonly T[],
  nextRecord: T,
): T[] {
  const filtered = records.filter((r) => r.intent_id !== nextRecord.intent_id);
  filtered.push(nextRecord);
  return filtered;
}
