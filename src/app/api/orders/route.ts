import { NextResponse } from "next/server";
import { listOrders, placeOrder } from "@/core/orders";
import { placeOrderSchema } from "@/core/validation";
import { getDb } from "@/db";
import { handleRouteError, parseJsonBody, resolveAuth } from "@/lib/http";

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const orders = await listOrders(db, ctx.userId);
    return NextResponse.json({ orders }, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const body = await parseJsonBody(request);
    const input = placeOrderSchema.parse(body);
    const order = await placeOrder(db, ctx.userId, input);
    return NextResponse.json(order, { status: 201 });
  } catch (err) {
    return handleRouteError(err);
  }
}
