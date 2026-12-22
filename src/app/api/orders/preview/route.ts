import { NextResponse } from "next/server";
import { previewOrder } from "@/core/orders";
import { previewOrderSchema } from "@/core/validation";
import { getDb } from "@/db";
import { handleRouteError, resolveAuth } from "@/lib/http";

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const rawText = await request.text();
    const body = rawText.trim().length === 0 ? {} : JSON.parse(rawText);
    const input = previewOrderSchema.parse(body);
    const preview = await previewOrder(db, ctx.userId, input);
    return NextResponse.json(preview, { status: 200 });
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
