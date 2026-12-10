import assert from "node:assert/strict";
import type {
  EmbeddingProviderAdapter,
  EmbeddingProviderCreateOptions,
} from "openclaw/plugin-sdk/embedding-providers";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { expect } from "vitest";
import { openSoundRecall } from "../examples/audio-recall/recall.js";
import google from "../extensions/google/index.js";

export function googleAdapter() {
  let adapter: EmbeddingProviderAdapter | undefined;
  google.register(
    createTestPluginApi({
      registerEmbeddingProvider: (value) => {
        adapter = value;
      },
    }),
  );
  assert(adapter);
  return adapter;
}

// Two seconds of signed 16-bit mono PCM. The high tone pulses twice per
// second; the low tone is continuous. No speech, names, or audio downloads.
function toneWav(hz: number, pulsed: boolean) {
  const rate = 16000;
  const samples = 2 * rate;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    if (!pulsed || i % (rate / 2) < rate / 4) {
      wav.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * hz * i) / rate)), 44 + 2 * i);
    }
  }
  return wav;
}

export async function expectSoundRecall(options: EmbeddingProviderCreateOptions) {
  const recall = await openSoundRecall(googleAdapter(), options, "synthetic-session");
  try {
    for (const [startMs, hz, pulsed] of [
      [0, 100, false],
      [12000, 1800, true],
    ] as const) {
      const wav = toneWav(hz, pulsed);
      await recall.add({ startMs, transcript: "Hear that?" }, wav, "audio/wav");
      wav.fill(0); // No original clip available to the later query.
    }
    for (const [query, expectedMs] of [
      ["a high-pitched repeating beep", 12000],
      ["a low steady hum", 0],
    ] as const) {
      const hits = await recall.search(query);
      expect(hits.map((hit) => hit.transcript)).toEqual(["Hear that?", "Hear that?"]);
      const [best, second] = hits;
      assert(best && second);
      expect(best).toEqual({
        sourceId: "synthetic-session",
        startMs: expectedMs,
        transcript: "Hear that?",
        score: expect.any(Number),
      });
      expect(best.score).toBeGreaterThan(second.score);
    }
  } finally {
    await recall.close();
  }
}
