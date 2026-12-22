import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gt, isNull } from "drizzle-orm";
import type { Database } from "@/db";
import { tokens, users } from "@/db/schema";
import { TOKEN_TTL_SECONDS, type TokenKind } from "./constants";
import { CoreError } from "./errors";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_BYTES = 16;

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64")}$${derived.toString("base64")}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") {
    return false;
  }

  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const saltB64 = parts[4];
  const expectedB64 = parts[5];

  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p) || !saltB64 || !expectedB64) {
    return false;
  }

  const salt = Buffer.from(saltB64, "base64");
  const expected = Buffer.from(expectedB64, "base64");
  if (salt.length === 0 || expected.length === 0) {
    return false;
  }

  const derived = await scryptAsync(password, salt, expected.length, {
    N: n,
    r,
    p,
    maxmem: 64 * 1024 * 1024,
  });

  if (derived.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(derived, expected);
}

const TOKEN_PREFIX: Record<TokenKind, string> = {
  session: "twg_sess_",
  mcp: "twg_mcp_",
  eval: "twg_eval_",
};

export function generateOpaqueToken(kind: TokenKind): string {
  return `${TOKEN_PREFIX[kind]}${randomBytes(32).toString("base64url")}`;
}

export function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export interface AuthContext {
  userId: string;
  tokenId: string;
  tokenKind: TokenKind;
  isEval: boolean;
}

/**
 * Look up an active, unrevoked, unexpired opaque token by its SHA-256 hash.
 * Updates `last_used_at` opportunistically without blocking auth semantics.
 */
export async function authenticateToken(db: Database, rawToken: string): Promise<AuthContext | null> {
  if (!rawToken || rawToken.trim().length === 0) {
    return null;
  }

  const tokenHash = hashToken(rawToken.trim());
  const now = new Date();

  const rows = await db
    .select({
      tokenId: tokens.id,
      userId: tokens.userId,
      kind: tokens.kind,
      isEval: users.isEval,
    })
    .from(tokens)
    .innerJoin(users, eq(tokens.userId, users.id))
    .where(and(eq(tokens.tokenHash, tokenHash), isNull(tokens.revokedAt), gt(tokens.expiresAt, now)))
    .limit(1);

  const row = rows[0];
  if (!row) {
    return null;
  }

  await db
    .update(tokens)
    .set({ lastUsedAt: now })
    .where(eq(tokens.id, row.tokenId));

  return {
    userId: row.userId,
    tokenId: row.tokenId,
    tokenKind: row.kind as TokenKind,
    isEval: row.isEval,
  };
}

export async function revokeTokenById(
  db: Database,
  userId: string,
  tokenId: string,
): Promise<boolean> {
  const updated = await db
    .update(tokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(tokens.id, tokenId), eq(tokens.userId, userId), isNull(tokens.revokedAt)))
    .returning({ id: tokens.id });

  return updated.length > 0;
}

export interface McpTokenSummaryDTO {
  id: string;
  label: string | null;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface CreatedMcpTokenDTO {
  id: string;
  label: string | null;
  token: string;
  expires_at: string;
  created_at: string;
}

/**
 * Create a persistent MCP bearer token for a signed-up (non-eval) user.
 * Raw token is returned once; only its SHA-256 hash is persisted.
 */
export async function createMcpToken(
  db: Database,
  userId: string,
  label?: string,
): Promise<CreatedMcpTokenDTO> {
  const [user] = await db
    .select({ id: users.id, isEval: users.isEval })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!user) {
    throw new CoreError("NOT_FOUND", "User not found.", 404);
  }
  if (user.isEval) {
    throw new CoreError(
      "EVAL_USER_FORBIDDEN",
      "Eval users cannot create persistent MCP tokens.",
      403,
    );
  }

  const rawToken = generateOpaqueToken("mcp");
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + TOKEN_TTL_SECONDS.mcp * 1000);

  const [created] = await db
    .insert(tokens)
    .values({
      userId: user.id,
      tokenHash,
      kind: "mcp",
      label: label?.trim() || null,
      expiresAt,
    })
    .returning({
      id: tokens.id,
      label: tokens.label,
      expiresAt: tokens.expiresAt,
      createdAt: tokens.createdAt,
    });

  if (!created) {
    throw new Error("Failed to create MCP token.");
  }

  return {
    id: created.id,
    label: created.label,
    token: rawToken,
    expires_at: created.expiresAt.toISOString(),
    created_at: created.createdAt.toISOString(),
  };
}

export async function listMcpTokens(db: Database, userId: string): Promise<McpTokenSummaryDTO[]> {
  const rows = await db
    .select({
      id: tokens.id,
      label: tokens.label,
      createdAt: tokens.createdAt,
      expiresAt: tokens.expiresAt,
      lastUsedAt: tokens.lastUsedAt,
      revokedAt: tokens.revokedAt,
    })
    .from(tokens)
    .where(and(eq(tokens.userId, userId), eq(tokens.kind, "mcp")))
    .orderBy(desc(tokens.createdAt));

  return rows.map((r) => ({
    id: r.id,
    label: r.label,
    created_at: r.createdAt.toISOString(),
    expires_at: r.expiresAt.toISOString(),
    last_used_at: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
    revoked_at: r.revokedAt ? r.revokedAt.toISOString() : null,
  }));
}

export async function revokeMcpTokenById(
  db: Database,
  userId: string,
  tokenId: string,
): Promise<boolean> {
  const updated = await db
    .update(tokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(tokens.id, tokenId),
        eq(tokens.userId, userId),
        eq(tokens.kind, "mcp"),
        isNull(tokens.revokedAt),
      ),
    )
    .returning({ id: tokens.id });

  return updated.length > 0;
}

export function extractBearerToken(authorizationHeader: string | null): string | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match || !match[1]) return null;
  return match[1].trim() || null;
}
