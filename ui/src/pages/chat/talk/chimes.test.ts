import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { prepareTalkChimes } from "./chimes-gesture.ts";
import { TalkChimes } from "./chimes.ts";
import { MockAudioBufferSource } from "./input.test-support.ts";
import type { RealtimeTalkStatus } from "./shared.ts";

const allCues = { wake: true, bye: true, follow: true };

function runCues(statuses: RealtimeTalkStatus[], replacement = false, enabled = allCues) {
  const play = vi.fn();
  const cancel = vi.fn();
  const cues = new TalkChimes(enabled, replacement, play, cancel);
  for (const status of statuses) {
    cues.status(status, true);
  }
  return { cues, play, cancel };
}

it("plays wake once and bye once on clean stop", () => {
  const { cues, play } = runCues([
    "connecting",
    "listening",
    "thinking",
    "connecting",
    "listening",
  ]);
  cues.end(true);
  cues.status("idle", true);
  expect(play.mock.calls).toEqual([["wake"], ["bye"]]);
});

it("does not sound on failed startup or an unready stop", () => {
  const { cues, play } = runCues(["error", "listening"]);
  cues.end(true);
  new TalkChimes(allCues, false, play, vi.fn()).end(true);
  expect(play).not.toHaveBeenCalled();
});

it.each(["error", "replacement"] as const)("cancels instead of playing bye on %s", (reason) => {
  const { cues, play, cancel } = runCues(["listening"]);
  if (reason === "error") {
    cues.status("error", true);
  } else {
    cues.end(false);
  }
  cues.status("idle", true);
  expect(play.mock.calls).toEqual([["wake"]]);
  expect(cancel).toHaveBeenCalledOnce();
});

it("keeps a ready replacement silent until clean end", () => {
  const { play } = runCues(["listening", "idle"], true);
  expect(play.mock.calls).toEqual([["bye"]]);
});

it("suppresses wake when microphone echo cancellation is not active", () => {
  const { cues, play } = runCues([]);
  cues.status("listening", false);
  cues.status("listening", true);
  expect(play).not.toHaveBeenCalled();
  cues.end(true);
  expect(play.mock.calls).toEqual([["bye"]]);
});

it("plays follow only when split capture reports a resumed reply, never on realtime statuses or after Stop", () => {
  const followOnly = { wake: false, bye: false, follow: true };
  const { cues, play } = runCues(["listening", "thinking", "listening"], false, followOnly);
  expect(play).not.toHaveBeenCalled();
  cues.resumedSplitCapture(true);
  cues.resumedSplitCapture(true);
  cues.end(true);
  cues.resumedSplitCapture(true);
  expect(play.mock.calls).toEqual([["follow"], ["follow"]]);
});

it("retries a failed cue download on the next Talk call", async () => {
  const source = new MockAudioBufferSource();
  const fetchCue = vi.fn(async (url: string) => ({
    ok: !url.includes("chime_wake") || fetchCue.mock.calls.length > 1,
    arrayBuffer: async () => new ArrayBuffer(0),
  }));
  vi.stubGlobal("fetch", fetchCue);
  vi.stubGlobal(
    "AudioContext",
    class {
      state = "running";
      resume = async () => {};
      decodeAudioData = async () => ({});
      createBufferSource = () => source;
    },
  );
  try {
    prepareTalkChimes();
    await vi.dynamicImportSettled();
    new TalkChimes(allCues, false).status("listening", true);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(source.start).not.toHaveBeenCalled();

    prepareTalkChimes();
    await vi.dynamicImportSettled();
    new TalkChimes(allCues, false).status("listening", true);
    await vi.waitFor(() => expect(source.start).toHaveBeenCalledOnce());
    expect(fetchCue).toHaveBeenCalledTimes(4);
  } finally {
    vi.unstubAllGlobals();
  }
});

async function startLoadingCue(cue: "wake" | "bye" | "follow") {
  vi.resetModules();
  const chimes = await import("./chimes.ts");
  const source = new MockAudioBufferSource();
  const download = createDeferred();
  vi.stubGlobal("fetch", async () => {
    await download.promise;
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) };
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  chimes.loadTalkChimes({
    state: "running",
    decodeAudioData: async () => ({}),
    createBufferSource: () => source,
  } as unknown as AudioContext);
  const enabled = { wake: cue === "wake", bye: cue === "bye", follow: cue === "follow" };
  const call = new chimes.TalkChimes(enabled, false);
  call.status("listening", true);
  if (cue === "follow") {
    call.resumedSplitCapture(true);
  }
  const finishLoading = async () => {
    download.resolve();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  };
  return { call, source, finishLoading };
}

it.each(["wake", "follow"] as const)("does not start a loading %s cue after mute", async (cue) => {
  const { call, source, finishLoading } = await startLoadingCue(cue);
  call.muted();
  await finishLoading();
  expect(source.start).not.toHaveBeenCalled();
});

it.each(["wake", "follow"] as const)("plays a %s cue until mute", async (cue) => {
  const { call, source, finishLoading } = await startLoadingCue(cue);
  await finishLoading();
  expect(source.start).toHaveBeenCalledOnce();
  expect(source.stop).not.toHaveBeenCalled();
  call.muted();
  expect(source.stop).toHaveBeenCalledOnce();
});

it("plays bye in full when a muted call ends", async () => {
  const { call, source, finishLoading } = await startLoadingCue("bye");
  call.muted();
  call.end(true);
  call.muted();
  await finishLoading();
  expect(source.start).toHaveBeenCalledOnce();
  call.muted();
  expect(source.stop).not.toHaveBeenCalled();
});
