import { NextResponse } from "next/server";
import { getProfileByUserId, updateProfileByUserId } from "@/core/users";
import { updateProfileSchema } from "@/core/validation";
import { getDb } from "@/db";
import { handleRouteError, parseJsonBody, resolveAuth } from "@/lib/http";

export async function GET(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const profile = await getProfileByUserId(db, ctx.userId);
    return NextResponse.json({ profile }, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}

async function handleUpdate(request: Request): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const body = await parseJsonBody(request);
    const input = updateProfileSchema.parse(body);
    const profile = await updateProfileByUserId(db, ctx.userId, input);
    return NextResponse.json({ profile }, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}

export async function PUT(request: Request): Promise<NextResponse> {
  return handleUpdate(request);
}

export async function PATCH(request: Request): Promise<NextResponse> {
  return handleUpdate(request);
}
