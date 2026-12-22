import { randomUUID } from "node:crypto";
import { ZodError } from "zod";
import { CoreError } from "@/core/errors";

export interface McpTextBlock {
  type: "text";
  text: string;
}

export type McpToolSuccess<T extends Record<string, unknown>> = {
  content: McpTextBlock[];
  structuredContent: T;
};

export type McpToolFailure = {
  isError: true;
  content: McpTextBlock[];
};

export async function runMcpTool<T extends Record<string, unknown>>(
  fn: () => Promise<T>,
): Promise<McpToolSuccess<T> | McpToolFailure> {
  try {
    const output = await fn();
    return {
      content: [{ type: "text", text: JSON.stringify(output) }],
      structuredContent: output,
    };
  } catch (err) {
    if (err instanceof CoreError) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              code: err.code,
              message: err.message,
              ...(err.details ? { details: err.details } : {}),
            }),
          },
        ],
      };
    }

    if (err instanceof ZodError) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              code: "VALIDATION_ERROR",
              message: "Invalid tool arguments.",
              issues: err.issues.map((i) => ({
                path: i.path.join("."),
                message: i.message,
              })),
            }),
          },
        ],
      };
    }

    const errorId = randomUUID();
    console.error(`MCP tool internal error [${errorId}]:`, err);
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            code: "INTERNAL_ERROR",
            message: "An unexpected error occurred.",
            error_id: errorId,
          }),
        },
      ],
    };
  }
}
