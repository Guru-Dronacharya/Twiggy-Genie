import { NextResponse } from "next/server";
import { addToCart } from "@/core/cart";
import { addCartItemSchema } from "@/core/validation";
import { getDb } from "@/db";
import { handleRouteError, parseJsonBody, resolveAuth } from "@/lib/http";

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const body = await parseJsonBody(request);
    const input = addCartItemSchema.parse(body);
    const cart = await addToCart(db, ctx.userId, input);
    return NextResponse.json(cart, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}
