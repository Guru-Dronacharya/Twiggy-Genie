import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { authenticateToken, extractBearerToken, type AuthContext } from "@/core/auth";
import { SESSION_COOKIE_NAME, TOKEN_TTL_SECONDS } from "@/core/constants";
import { CoreError } from "@/core/users";
import { getDb, type Database } from "@/db";

export function isCookieSecure(): boolean {
  if (process.env.COOKIE_SECURE === "true") return true;
  if (process.env.COOKIE_SECURE === "false") return false;
  return process.env.NODE_ENV === "production";
}

export function setSessionCookie(response: NextResponse, token: string): void {
  response.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: token,
    httpOnly: true,
    secure: isCookieSecure(),
    sameSite: "lax",
    path: "/",
    maxAge: TOKEN_TTL_SECONDS.session,
  });
}

export function clearSessionCookie(response: NextResponse): void {
  response.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: "",
    httpOnly: true,
    secure: isCookieSecure(),
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
}

function readCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const value = part.slice(idx + 1).trim();
      return value ? decodeURIComponent(value) : null;
    }
  }
  return null;
}

export async function parseJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new CoreError("INVALID_JSON", "Request body must be valid JSON.", 400);
  }
}

export function extractRawAuthToken(request: Request): string | null {
  const bearer = extractBearerToken(request.headers.get("authorization"));
  const cookieToken = readCookieValue(request.headers.get("cookie"), SESSION_COOKIE_NAME);
  return bearer ?? cookieToken;
}

export async function resolveAuth(request: Request, db: Database = getDb()): Promise<AuthContext> {
  const rawToken = extractRawAuthToken(request);

  if (!rawToken) {
    throw new CoreError("UNAUTHORIZED", "Authentication required.", 401);
  }

  const ctx = await authenticateToken(db, rawToken);
  if (!ctx) {
    throw new CoreError("UNAUTHORIZED", "Invalid, expired, or revoked token.", 401);
  }

  return ctx;
}

export function handleRouteError(err: unknown): NextResponse {
  if (err instanceof CoreError) {
    return NextResponse.json(
      {
        error: {
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        },
      },
      { status: err.status },
    );
  }

  if (err instanceof ZodError) {
    return NextResponse.json(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid request payload.",
          issues: err.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        },
      },
      { status: 400 },
    );
  }

  console.error("Unhandled API error:", err);
  return NextResponse.json(
    { error: { code: "INTERNAL_ERROR", message: "Internal server error." } },
    { status: 500 },
  );
}
