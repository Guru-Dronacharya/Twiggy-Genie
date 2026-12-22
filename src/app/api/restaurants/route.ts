import { NextResponse } from "next/server";
import { searchRestaurants } from "@/core/catalog";
import { searchRestaurantsQuerySchema } from "@/core/validation";
import { getDb } from "@/db";
import { handleRouteError, resolveAuth } from "@/lib/http";

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const url = new URL(request.url);
    const rawParams = Object.fromEntries(url.searchParams.entries());
    const params = searchRestaurantsQuerySchema.parse(rawParams);
    const result = await searchRestaurants(db, ctx.userId, params);
    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}
