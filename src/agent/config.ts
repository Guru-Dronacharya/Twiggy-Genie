export type LlmProviderName = "google" | "groq";

export interface AgentRuntimeConfig {
  provider: LlmProviderName;
  model: string;
  apiKey: string;
  mcpUrl: string;
  maxSteps: number;
  maxRetries: number;
  maxHistoryMessages: number;
}

export const DEFAULT_MODELS: Record<LlmProviderName, string> = {
  google: "gemini-3.5-flash-lite",
  groq: "openai/gpt-oss-120b",
};

export function getRequiredMcpUrl(): string {
  const raw = process.env.MCP_URL?.trim();
  if (!raw) {
    throw new Error(
      "MCP_URL environment variable must be set (e.g. http://127.0.0.1:3000/mcp or https://twiggygenie-eight.vercel.app/mcp). Request Host headers are never trusted.",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid MCP_URL "${raw}". Must be an absolute http(s) URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid MCP_URL protocol "${parsed.protocol}". Must be http: or https:.`);
  }
  return parsed.toString();
}

export function getAgentConfig(): AgentRuntimeConfig {
  const rawProvider = (process.env.LLM_PROVIDER ?? "google").trim().toLowerCase();
  if (rawProvider !== "google" && rawProvider !== "groq") {
    throw new Error(`Unsupported LLM_PROVIDER "${rawProvider}". Expected "google" or "groq".`);
  }
  const provider: LlmProviderName = rawProvider;
  const model = process.env.LLM_MODEL?.trim() || DEFAULT_MODELS[provider];

  const apiKey =
    provider === "google"
      ? process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() || ""
      : process.env.GROQ_API_KEY?.trim() || "";

  if (!apiKey) {
    const keyName = provider === "google" ? "GOOGLE_GENERATIVE_AI_API_KEY" : "GROQ_API_KEY";
    throw new Error(`Missing ${keyName} for LLM_PROVIDER="${provider}".`);
  }

  const maxStepsRaw = Number(process.env.AGENT_MAX_STEPS ?? "8");
  const maxSteps = Number.isInteger(maxStepsRaw) && maxStepsRaw >= 1 && maxStepsRaw <= 20 ? maxStepsRaw : 8;

  const maxRetriesRaw = Number(process.env.AGENT_MAX_RETRIES ?? "2");
  const maxRetries =
    Number.isInteger(maxRetriesRaw) && maxRetriesRaw >= 0 && maxRetriesRaw <= 4 ? maxRetriesRaw : 2;

  return {
    provider,
    model,
    apiKey,
    mcpUrl: getRequiredMcpUrl(),
    maxSteps,
    maxRetries,
    maxHistoryMessages: 10,
  };
}
