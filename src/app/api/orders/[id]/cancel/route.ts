import { NextResponse } from "next/server";
import { cancelOrder } from "@/core/orders";
import { uuidParamSchema } from "@/core/validation";
import { getDb } from "@/db";
import { handleRouteError, resolveAuth } from "@/lib/http";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const { id } = await context.params;
    const orderId = uuidParamSchema.parse(id);
    const order = await cancelOrder(db, ctx.userId, orderId);
    return NextResponse.json(order, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}
