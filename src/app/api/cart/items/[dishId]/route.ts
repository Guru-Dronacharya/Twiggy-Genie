import { NextResponse } from "next/server";
import { removeFromCart, updateCartItem } from "@/core/cart";
import { updateCartItemSchema } from "@/core/validation";
import { getDb } from "@/db";
import { handleRouteError, parseJsonBody, resolveAuth } from "@/lib/http";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ dishId: string }> },
): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const { dishId } = await context.params;
    const body = await parseJsonBody(request);
    const input = updateCartItemSchema.parse(body);
    const cart = await updateCartItem(db, ctx.userId, { dish_id: dishId, ...input });
    return NextResponse.json(cart, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ dishId: string }> },
): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const { dishId } = await context.params;
    const cart = await removeFromCart(db, ctx.userId, dishId);
    return NextResponse.json(cart, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}
