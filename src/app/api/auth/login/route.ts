import { NextResponse } from "next/server";
import { loginUser } from "@/core/users";
import { loginSchema } from "@/core/validation";
import { getDb } from "@/db";
import { handleRouteError, parseJsonBody, setSessionCookie } from "@/lib/http";

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = await parseJsonBody(request);
    const input = loginSchema.parse(body);
    const result = await loginUser(getDb(), input);
    const response = NextResponse.json(result, { status: 200 });
    setSessionCookie(response, result.token);
    return response;
  } catch (err) {
    return handleRouteError(err);
  }
}
