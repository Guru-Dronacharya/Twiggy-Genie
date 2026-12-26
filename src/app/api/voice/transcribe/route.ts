import { NextResponse } from "next/server";
import {
  transcribeVoiceAudio,
  VoiceTranscribeError,
} from "@/agent/transcribe";
import { getDb } from "@/db";
import { handleRouteError, resolveAuth } from "@/lib/http";

export const maxDuration = 30;

export async function POST(request: Request): Promise<Response> {
  try {
    const db = getDb();
    await resolveAuth(request, db);

    const formData = await request.formData();
    const audioField = formData.get("audio");
    if (!audioField || typeof audioField === "string") {
      return NextResponse.json(
        {
          error: {
            code: "EMPTY_AUDIO",
            message: "No audio file was provided. Please record a voice clip and try again.",
          },
        },
        { status: 400 },
      );
    }

    const bytes = new Uint8Array(await audioField.arrayBuffer());
    const result = await transcribeVoiceAudio({
      audioBytes: bytes,
      mimeType: audioField.type || "audio/webm",
    });

    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    if (err instanceof VoiceTranscribeError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.status },
      );
    }
    return handleRouteError(err);
  }
}
