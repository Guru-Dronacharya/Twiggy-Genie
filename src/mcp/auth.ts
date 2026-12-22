import type { AuthInfo } from "@modelcontextprotocol/server";
import { authenticateToken } from "@/core/auth";
import { CoreError } from "@/core/errors";
import { getDb } from "@/db";

export async function verifyMcpToken(
  _req: Request,
  bearerToken?: string,
): Promise<AuthInfo | undefined> {
  if (!bearerToken) return undefined;

  const ctx = await authenticateToken(getDb(), bearerToken);
  if (!ctx) return undefined;

  return {
    token: bearerToken,
    clientId: ctx.userId,
    scopes: ["twiggy:mcp"],
    extra: {
      userId: ctx.userId,
      tokenId: ctx.tokenId,
      tokenKind: ctx.tokenKind,
      isEval: ctx.isEval,
    },
  };
}

export interface McpToolContext {
  http?: {
    authInfo?: AuthInfo;
    req?: Request;
  };
}

export function requireMcpUserId(ctx?: McpToolContext): string {
  const userId = ctx?.http?.authInfo?.extra?.userId;
  if (typeof userId !== "string" || userId.trim().length === 0) {
    throw new CoreError("UNAUTHORIZED", "Authentication required.", 401);
  }
  return userId;
}
