import { NextResponse } from "next/server";
import { revokeMcpTokenById } from "@/core/auth";
import { CoreError } from "@/core/errors";
import { uuidParamSchema } from "@/core/validation";
import { getDb } from "@/db";
import { handleRouteError, resolveAuth } from "@/lib/http";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  try {
    const db = getDb();
    const ctx = await resolveAuth(request, db);
    const { id } = await context.params;
    const tokenId = uuidParamSchema.parse(id);
    const revoked = await revokeMcpTokenById(db, ctx.userId, tokenId);
    if (!revoked) {
      throw new CoreError("NOT_FOUND", "MCP token not found.", 404);
    }
    return NextResponse.json({ ok: true }, { status: 200 });
  } catch (err) {
    return handleRouteError(err);
  }
}
