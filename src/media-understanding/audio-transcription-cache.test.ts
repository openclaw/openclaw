import { afterEach, expect, it, vi } from "vitest";
import type { MediaUnderstandingOutput } from "../../packages/media-understanding-common/src/types.js";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  AudioSharingUnavailableError,
  shareAudioTranscription,
} from "./audio-transcription-cache.js";

const output: MediaUnderstandingOutput = {
  kind: "audio.transcription",
  attachmentIndex: 3,
  text: "hello",
  provider: "fixture",
  model: "fixture",
};
afterEach(() => vi.useRealTimers());

it("joins in-flight work and retains only an immutable index-free result", async () => {
  const generation = {};
  const ready = createDeferred<MediaUnderstandingOutput>();
  const transcribe = vi.fn(() => ready.promise);
  const first = shareAudioTranscription(generation, "voice", transcribe);
  const second = shareAudioTranscription(generation, "voice", transcribe);
  await Promise.resolve();
  expect(transcribe).toHaveBeenCalledTimes(1);
  ready.resolve(output);
  const results = await Promise.all([first, second]);
  const { attachmentIndex: _, ...expected } = output;
  expect(results[0]).toEqual(expected);
  expect(Object.isFrozen(results[0])).toBe(true);
  expect(results[1]).toBe(results[0]);
  expect(await shareAudioTranscription(generation, "voice", transcribe)).toBe(results[0]);
  expect(transcribe).toHaveBeenCalledTimes(1);
  await shareAudioTranscription({}, "voice", transcribe);
  await shareAudioTranscription(generation, "different-voice", transcribe);
  expect(transcribe).toHaveBeenCalledTimes(3);
});

it("releases pending callers without retrying a failed scratch copy", async () => {
  const generation = {};
  const failure = new AudioSharingUnavailableError();
  const stage = vi.fn(async () => {
    throw failure;
  });
  const owner = shareAudioTranscription(generation, "voice", stage);
  const waiter = shareAudioTranscription(generation, "voice", stage);
  await Promise.all([expect(owner).rejects.toBe(failure), expect(waiter).rejects.toBe(failure)]);
  expect(stage).toHaveBeenCalledTimes(1);
});

it.each(["error", "empty"] as const)(
  "keeps a pending %s local to the original caller",
  async (kind) => {
    const generation = {};
    const ready = createDeferred<MediaUnderstandingOutput | null>();
    const first = shareAudioTranscription(generation, "voice", () => ready.promise);
    const retry = vi.fn(async () => ({ ...output, text: "second account" }));
    const second = shareAudioTranscription(generation, "voice", retry);
    expect(retry).not.toHaveBeenCalled();
    if (kind === "error") {
      ready.reject(new Error("first account failed"));
      await expect(first).rejects.toThrow("first account failed");
    } else {
      ready.resolve(null);
      expect(await first).toBeNull();
    }
    const result = await second;
    expect(result?.text).toBe("second account");
    expect(result).not.toHaveProperty("attachmentIndex");
    expect(Object.isFrozen(result)).toBe(true);
    expect(retry).toHaveBeenCalledTimes(1);
    const cached = await shareAudioTranscription(generation, "voice", retry);
    expect(await shareAudioTranscription(generation, "voice", retry)).toBe(cached);
    expect(retry).toHaveBeenCalledTimes(2);
  },
);

it("expires successful results after fifteen seconds without extending on reads", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(0);
  const generation = {};
  const transcribe = vi.fn(async () => output);
  await shareAudioTranscription(generation, "voice", transcribe);
  vi.setSystemTime(14_999);
  await shareAudioTranscription(generation, "voice", transcribe);
  expect(transcribe).toHaveBeenCalledTimes(1);
  vi.setSystemTime(15_000);
  await shareAudioTranscription(generation, "voice", transcribe);
  expect(transcribe).toHaveBeenCalledTimes(2);
});

it("does not retain oversized results", async () => {
  const generation = {};
  const transcribe = vi.fn(async () => ({ ...output, text: "x".repeat(65_537) }));
  await shareAudioTranscription(generation, "voice", transcribe);
  await shareAudioTranscription(generation, "voice", transcribe);
  expect(transcribe).toHaveBeenCalledTimes(2);
});

it("bounds pending entries without evicting work that other callers can join", async () => {
  const generation = {};
  const ready = createDeferred<MediaUnderstandingOutput>();
  const transcribe = vi.fn(() => ready.promise);
  const pending = Array.from({ length: 64 }, (_, index) =>
    shareAudioTranscription(generation, String(index), transcribe),
  );
  const overflow = vi.fn(async () => output);
  await shareAudioTranscription(generation, "overflow", overflow);
  await shareAudioTranscription(generation, "overflow", overflow);
  expect(overflow).toHaveBeenCalledTimes(2);
  const joined = shareAudioTranscription(generation, "0", transcribe);
  expect(transcribe).toHaveBeenCalledTimes(64);
  ready.resolve(output);
  await Promise.all([...pending, joined]);
});
