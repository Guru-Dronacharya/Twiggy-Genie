import { createMCPClient } from "@ai-sdk/mcp";
import type { ToolSet } from "ai";

export interface TwiggyMcpConnection {
  tools: ToolSet;
  close: () => Promise<void>;
}

/**
 * Connects strictly to the configured MCP_URL over Streamable HTTP using the
 * authenticated user's Bearer token. Never calls core/ ordering functions directly.
 */
export async function connectTwiggyMcp(params: {
  mcpUrl: string;
  userToken: string;
}): Promise<TwiggyMcpConnection> {
  const client = await createMCPClient({
    transport: {
      type: "http",
      url: params.mcpUrl,
      headers: {
        Authorization: `Bearer ${params.userToken}`,
      },
    },
  });

  try {
    const tools = (await client.tools()) as ToolSet;
    return {
      tools,
      close: async () => {
        await client.close();
      },
    };
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}
