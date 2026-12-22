import { NextResponse } from "next/server";
import { createAgentSession, getOrCreateAgentSession } from "@/agent/session";
import { getDb } from "@/db";
import { handleRouteError, resolveAuth } from "@/lib/http";

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const url = new URL(request.url);
    const sessionId = url.searchParams.get("session_id") ?? undefined;
    const session = await getOrCreateAgentSession(db, ctx.userId, sessionId);
    return NextResponse.json({ session }, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const session = await createAgentSession(db, ctx.userId);
    return NextResponse.json({ session }, { status: 201 });
  } catch (err) {
    return handleRouteError(err);
  }
}
