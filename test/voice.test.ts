import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { boundedAudio, voiceFromEnv } from "../src/communications/voice.ts";

test("voice uses the configured models, sends multipart audio, and returns synthesized bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "avraxe-voice-"));
  try {
    const path = join(dir, "key");
    await writeFile(path, "fixture-key", { mode: 0o600 });
    const calls: string[] = [];
    const voice = voiceFromEnv({
      AVRAXE_VOICE_KEY_FILE: path, AVRAXE_VOICE_TRANSCRIPTION_MODEL: "fixture-stt", AVRAXE_VOICE_SYNTHESIS_MODEL: "fixture-tts",
    }, async (url, init) => {
      calls.push(String(url));
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-key");
      assert.equal(init?.redirect, "error");
      if (init?.body instanceof FormData) {
        assert.equal(init.body.get("model"), "fixture-stt");
        const audio = init.body.get("file");
        assert.ok(audio instanceof File);
        assert.equal(await audio.text(), "audio fixture");
        return Response.json({ text: "A scoped transcript" });
      }
      assert.deepEqual(JSON.parse(String(init?.body)), {
        model: "fixture-tts", input: "Stored agent reply", voice: "fixture-voice", response_format: "mp3",
      });
      return new Response("audio result");
    })!;
    await assert.rejects(voice.transcribe(Buffer.from("fixture"), "text/html"), { status: 400 });
    assert.equal(await voice.transcribe(Buffer.from("audio fixture"), "audio/webm"), "A scoped transcript");
    assert.equal((await voice.speak("Stored agent reply", "fixture-voice")).toString(), "audio result");
    assert.deepEqual(calls, ["https://api.openai.com/v1/audio/transcriptions", "https://api.openai.com/v1/audio/speech"]);
    await assert.rejects(boundedAudio((async function* () { yield Buffer.from("123"); yield Buffer.from("45"); })(), 4), { status: 413 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
