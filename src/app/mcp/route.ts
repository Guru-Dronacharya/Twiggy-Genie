import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { verifyMcpToken } from "@/mcp/auth";
import { registerTwiggyTools } from "@/mcp/server";

const handler = createMcpHandler(
  (server) => {
    registerTwiggyTools(server);
  },
  {
    serverInfo: {
      name: "twiggy-mcp",
      version: "1.0.0",
    },
  },
);

const protectedHandler = withMcpAuth(handler, verifyMcpToken, {
  required: true,
});

export { protectedHandler as GET, protectedHandler as POST, protectedHandler as DELETE };
