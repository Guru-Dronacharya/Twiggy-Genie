import { NextResponse } from "next/server";
import { createEvalUserAndToken } from "@/core/users";
import { evalTokenSchema } from "@/core/validation";
import { getDb } from "@/db";
import { handleRouteError, parseJsonBody } from "@/lib/http";

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = await parseJsonBody(request);
    const input = evalTokenSchema.parse(body);
    const result = await createEvalUserAndToken(getDb(), input);
    return NextResponse.json({ token: result.token }, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}
