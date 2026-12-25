import { NextResponse } from "next/server";
import { getSuggestions } from "@/core/suggestions";
import { getDb } from "@/db";
import { handleRouteError, resolveAuth } from "@/lib/http";

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const result = await getSuggestions(db, ctx.userId);
    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}
