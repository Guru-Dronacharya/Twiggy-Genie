import { generateText, type LanguageModel } from "ai";
import { createLanguageModel, isRateLimitError } from "./provider";

export const MAX_VOICE_BYTES = 10 * 1024 * 1024; // 10 MB (under Gemini 20 MB inline limit)
export const MAX_VOICE_SECONDS = 30;

export const SUPPORTED_AUDIO_MIME_TYPES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/m4a",
  "audio/mpeg",
  "audio/mp3",
  "audio/mpga",
  "audio/wav",
  "audio/aac",
  "audio/flac",
  "audio/aiff",
  "audio/pcm",
]);

export function normalizeAudioMimeType(rawType: string | null | undefined): string {
  const base = (rawType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return base;
}

export function isSupportedAudioMimeType(rawType: string | null | undefined): boolean {
  const base = normalizeAudioMimeType(rawType);
  return SUPPORTED_AUDIO_MIME_TYPES.has(base);
}

export function cleanTextForSpeech(text: string): string {
  return text
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/^[#>*\-•]+\s*/gm, "")
    .replace(/₹\s*(\d+)/g, "$1 rupees")
    .replace(/\s+/g, " ")
    .trim();
}

export class VoiceTranscribeError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export async function transcribeVoiceAudio(params: {
  audioBytes: Uint8Array;
  mimeType: string;
  model?: LanguageModel;
  providerLabel?: string;
  modelLabel?: string;
}): Promise<{ transcript: string; provider: string; model: string }> {
  if (params.audioBytes.byteLength === 0) {
    throw new VoiceTranscribeError(
      "EMPTY_AUDIO",
      "No audio was recorded. Please speak into your microphone and try again.",
      400,
    );
  }
  if (params.audioBytes.byteLength > MAX_VOICE_BYTES) {
    throw new VoiceTranscribeError(
      "AUDIO_TOO_LARGE",
      "Audio clip is too large. Please keep voice clips under 30 seconds.",
      413,
    );
  }

  const baseMime = normalizeAudioMimeType(params.mimeType);
  if (!isSupportedAudioMimeType(baseMime)) {
    throw new VoiceTranscribeError(
      "UNSUPPORTED_AUDIO_FORMAT",
      `Unsupported audio format "${baseMime || "unknown"}".`,
      400,
    );
  }

  let resolvedModel: LanguageModel;
  let providerLabel: string;
  let modelLabel: string;
  if (params.model) {
    resolvedModel = params.model;
    providerLabel = params.providerLabel ?? "mock";
    modelLabel = params.modelLabel ?? "mock";
  } else {
    const created = createLanguageModel();
    resolvedModel = created.model;
    providerLabel = created.provider;
    modelLabel = created.modelId;
  }

  try {
    const result = await generateText({
      model: resolvedModel,
      maxRetries: 1,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "Transcribe this food-ordering voice clip verbatim into natural Roman-script Hinglish (or English if spoken in English). Return ONLY the transcript text with no quotes, markdown, or commentary. If there is no intelligible speech, return an empty string.",
            },
            {
              type: "file",
              data: params.audioBytes,
              mediaType: baseMime,
            },
          ],
        },
      ],
    });

    const transcript = result.text.trim();
    if (!transcript) {
      throw new VoiceTranscribeError(
        "EMPTY_TRANSCRIPT",
        "Could not hear any speech in that recording. Please try again or type your message.",
        422,
      );
    }

    return { transcript, provider: providerLabel, model: modelLabel };
  } catch (err) {
    if (err instanceof VoiceTranscribeError) throw err;
    if (isRateLimitError(err)) {
      throw new VoiceTranscribeError(
        "RATE_LIMITED",
        "Voice transcription hit the free LLM tier rate limit. Please wait a few seconds or type your message.",
        429,
      );
    }
    throw new VoiceTranscribeError(
      "TRANSCRIPTION_FAILED",
      "Could not transcribe audio right now. Please try again or type your message.",
      502,
    );
  }
}
