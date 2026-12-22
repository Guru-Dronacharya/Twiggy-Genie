import { NextResponse } from "next/server";
import { revokeTokenById } from "@/core/auth";
import { getDb } from "@/db";
import { clearSessionCookie, handleRouteError, resolveAuth } from "@/lib/http";

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    await revokeTokenById(db, ctx.userId, ctx.tokenId);
    const response = NextResponse.json({ ok: true }, { status: 200 });
    clearSessionCookie(response);
    return response;
  } catch (err) {
    return handleRouteError(err);
  }
}
