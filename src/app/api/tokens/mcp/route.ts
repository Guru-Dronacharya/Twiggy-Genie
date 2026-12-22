import { NextResponse } from "next/server";
import { createMcpToken, listMcpTokens } from "@/core/auth";
import { createMcpTokenSchema } from "@/core/validation";
import { getDb } from "@/db";
import { handleRouteError, resolveAuth } from "@/lib/http";

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const tokens = await listMcpTokens(db, ctx.userId);
    return NextResponse.json({ tokens }, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const rawText = await request.text();
    const body = rawText.trim().length === 0 ? {} : JSON.parse(rawText);
    const input = createMcpTokenSchema.parse(body);
    const created = await createMcpToken(db, ctx.userId, input.label);
    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    if (err instanceof SyntaxError) {
      return NextResponse.json(
        { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
        { status: 400 },
      );
    }
    return handleRouteError(err);
  }
}
