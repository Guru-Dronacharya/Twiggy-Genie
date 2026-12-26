import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import {
  cleanTextForSpeech,
  isSupportedAudioMimeType,
  transcribeVoiceAudio,
  VoiceTranscribeError,
} from "@/agent/transcribe";

function mockTextResponse(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop" as const, raw: undefined },
    usage: {
      inputTokens: { total: 40, noCache: 40, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 10, text: 10, reasoning: undefined },
    },
    warnings: [],
    stream: simulateReadableStream({ chunks: [] }),
  };
}

describe("Hinglish voice transcription helpers", () => {
  it("validates Gemini-supported audio MIME types including codec parameters", () => {
    expect(isSupportedAudioMimeType("audio/webm")).toBe(true);
    expect(isSupportedAudioMimeType("audio/webm;codecs=opus")).toBe(true);
    expect(isSupportedAudioMimeType("audio/mp4")).toBe(true);
    expect(isSupportedAudioMimeType("audio/ogg;codecs=opus")).toBe(true);
    expect(isSupportedAudioMimeType("audio/wav")).toBe(true);
    expect(isSupportedAudioMimeType("text/plain")).toBe(false);
    expect(isSupportedAudioMimeType("")).toBe(false);
  });

  it("cleans markdown and rupee symbols for browser speechSynthesis", () => {
    expect(cleanTextForSpeech("**Kadai Paneer** is `₹272`!\n- ETA 25 min")).toBe(
      "Kadai Paneer is 272 rupees! ETA 25 min",
    );
  });

  it("transcribes audio into Roman-script Hinglish via model and handles empty/rate-limit errors", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: async () => mockTextResponse("300 ke andar kuch spicy veg batao, mungfali nahi"),
    });
    const ok = await transcribeVoiceAudio({
      audioBytes: new Uint8Array([1, 2, 3, 4]),
      mimeType: "audio/webm;codecs=opus",
      model,
    });
    expect(ok.transcript).toBe("300 ke andar kuch spicy veg batao, mungfali nahi");

    await expect(
      transcribeVoiceAudio({
        audioBytes: new Uint8Array([]),
        mimeType: "audio/webm",
        model,
      }),
    ).rejects.toMatchObject({ code: "EMPTY_AUDIO", status: 400 });

    await expect(
      transcribeVoiceAudio({
        audioBytes: new Uint8Array([1, 2, 3]),
        mimeType: "text/plain",
        model,
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_AUDIO_FORMAT", status: 400 });

    const silentModel = new MockLanguageModelV4({
      doGenerate: async () => mockTextResponse("   "),
    });
    await expect(
      transcribeVoiceAudio({
        audioBytes: new Uint8Array([1, 2, 3]),
        mimeType: "audio/webm",
        model: silentModel,
      }),
    ).rejects.toMatchObject({ code: "EMPTY_TRANSCRIPT", status: 422 });

    const rlModel = new MockLanguageModelV4({
      doGenerate: async () => {
        throw Object.assign(new Error("429 RESOURCE_EXHAUSTED"), { status: 429 });
      },
    });
    await expect(
      transcribeVoiceAudio({
        audioBytes: new Uint8Array([1, 2, 3]),
        mimeType: "audio/webm",
        model: rlModel,
      }),
    ).rejects.toBeInstanceOf(VoiceTranscribeError);
    await expect(
      transcribeVoiceAudio({
        audioBytes: new Uint8Array([1, 2, 3]),
        mimeType: "audio/webm",
        model: rlModel,
      }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED", status: 429 });
  });
});
