import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import type { LanguageModel } from "ai";
import { getAgentConfig, type LlmProviderName } from "./config";

export function createLanguageModel(params?: {
  provider?: LlmProviderName;
  model?: string;
  apiKey?: string;
}): { model: LanguageModel; provider: LlmProviderName; modelId: string } {
  const cfg = getAgentConfig();
  const provider = params?.provider ?? cfg.provider;
  const modelId = params?.model ?? cfg.model;
  const apiKey = params?.apiKey ?? cfg.apiKey;

  if (provider === "google") {
    const google = createGoogleGenerativeAI({ apiKey });
    return { model: google(modelId), provider, modelId };
  }

  const groq = createGroq({ apiKey });
  return { model: groq(modelId), provider, modelId };
}

export function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as {
    status?: number;
    statusCode?: number;
    message?: string;
    cause?: { status?: number; statusCode?: number; message?: string };
    data?: { error?: { status?: string; code?: number; message?: string } };
  };
  const status = e.status ?? e.statusCode ?? e.cause?.status ?? e.cause?.statusCode ?? e.data?.error?.code;
  if (status === 429) return true;
  const text = `${e.message ?? ""} ${e.cause?.message ?? ""} ${e.data?.error?.status ?? ""} ${e.data?.error?.message ?? ""}`;
  return /429|rate[_\s-]?limit|resource_exhausted|quota exceeded|too many requests/i.test(text);
}

export function getRetryAfterMs(err: unknown): number | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { responseHeaders?: Record<string, string> };
  const raw = e.responseHeaders?.["retry-after"] ?? e.responseHeaders?.["Retry-After"];
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0 && seconds <= 10) {
    return Math.ceil(seconds * 1000);
  }
  return null;
}

export async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
