import { NextResponse } from "next/server";
import { signupUser } from "@/core/users";
import { signupSchema } from "@/core/validation";
import { getDb } from "@/db";
import { handleRouteError, parseJsonBody, setSessionCookie } from "@/lib/http";

export async function POST(request: Request): Promise<NextResponse> {
  try {
    const body = await parseJsonBody(request);
    const input = signupSchema.parse(body);
    const result = await signupUser(getDb(), input);
    const response = NextResponse.json(result, { status: 201 });
    setSessionCookie(response, result.token);
    return response;
  } catch (err) {
    return handleRouteError(err);
  }
}
