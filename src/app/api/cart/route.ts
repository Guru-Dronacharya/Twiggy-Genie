import { NextResponse } from "next/server";
import { clearCart, viewCart } from "@/core/cart";
import { getDb } from "@/db";
import { handleRouteError, resolveAuth } from "@/lib/http";

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const cart = await viewCart(db, ctx.userId);
    return NextResponse.json(cart, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function DELETE(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const cart = await clearCart(db, ctx.userId);
    return NextResponse.json(cart, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}
