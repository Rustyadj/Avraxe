import { readFileSync } from "node:fs";
import { AppError, badRequest } from "../errors.ts";

const formats = new Map([["audio/webm", "webm"], ["audio/mp4", "mp4"], ["audio/wav", "wav"], ["audio/mpeg", "mp3"], ["audio/ogg", "ogg"]]);

export async function boundedAudio(source: AsyncIterable<Uint8Array>, limit: number) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of source) {
    size += chunk.byteLength;
    if (size > limit) throw new AppError(413, "AUDIO_TOO_LARGE", "Audio exceeds the byte limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function* responseChunks(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export interface VoiceProvider {
  transcribe(audio: Buffer, mime: string): Promise<string>;
  speak(input: string, voice: string): Promise<Buffer>;
}

export function voiceFromEnv(env: NodeJS.ProcessEnv, transport = fetch): VoiceProvider | undefined {
  const transcription = env.AVRAXE_VOICE_TRANSCRIPTION_MODEL?.trim();
  const synthesis = env.AVRAXE_VOICE_SYNTHESIS_MODEL?.trim();
  if (!transcription && !synthesis) return;
  const key = env.AVRAXE_VOICE_KEY_FILE && readFileSync(env.AVRAXE_VOICE_KEY_FILE, "utf8").trim();
  if (!transcription || !synthesis || !key) throw new Error("Voice requires both model IDs and a credential file");

  async function request(path: string, body: FormData | string) {
    const failed = () => new AppError(502, "VOICE_PROVIDER_FAILED", "The voice provider could not complete the request");
    const response = await transport("https://api.openai.com/v1/audio/" + path, {
      method: "POST", body, redirect: "error", signal: AbortSignal.timeout(20000),
      headers: { Authorization: "Bearer " + key, ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}) },
    }).catch(() => { throw failed(); });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw failed();
    }
    return boundedAudio(responseChunks(response.body), path === "speech" ? 4 * 1024 * 1024 : 64 * 1024);
  }

  return {
    async transcribe(audio, mime) {
      const extension = formats.get(mime);
      if (!extension || !audio.length) throw badRequest("Provide a nonempty supported audio file");
      const form = new FormData();
      form.set("model", transcription);
      form.set("file", new Blob([new Uint8Array(audio)], { type: mime }), "speech." + extension);
      const bytes = await request("transcriptions", form);
      let value: unknown;
      try { value = JSON.parse(bytes.toString()).text; } catch { /* Provider returned invalid JSON. */ }
      if (typeof value !== "string" || !value.trim() || value.length > 4000 || value.includes("\0")) {
        throw new AppError(502, "VOICE_INVALID_TRANSCRIPT", "The provider returned no usable transcript");
      }
      return value.trim();
    },
    async speak(input, voice) {
      if (!input.trim() || input.length > 4096) throw badRequest("The reply exceeds the speech input limit");
      return request("speech", JSON.stringify({ model: synthesis, input, voice, response_format: "mp3" }));
    },
  };
}
