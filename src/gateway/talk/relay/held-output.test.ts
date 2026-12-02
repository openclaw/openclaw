import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RealtimeVoiceBridgeCreateRequest } from "../../../talk/provider-contexts.js";
import { TalkRealtimeRelayHeldOutput } from "./held-output.js";
import { createIdleRelayProvider, makeRelayTransport } from "./index.test-support.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/** A provider behind the hold, and a log of what reaches the relay in which order. */
function createHeldProvider(replyStartHoldMs?: number) {
  const heldOutput = new TalkRealtimeRelayHeldOutput(replyStartHoldMs);
  const log: string[] = [];
  const bridge = makeRelayTransport();
  let provider: RealtimeVoiceBridgeCreateRequest | undefined;
  heldOutput
    .bind(
      createIdleRelayProvider((request) => {
        provider = request;
        return bridge;
      }),
    )
    .createBridge({
      providerConfig: {},
      onAudio: (audio) => log.push(`audio:${audio.toString()}`),
      onMark: (markName) => log.push(`mark:${markName}`),
      onTranscript: (role, text) => log.push(`${role}:${text}`),
      onClearAudio: () => log.push("clear"),
      onEvent: (event) => log.push(`event:${event.type}`),
      onResponseDone: (outcome) => log.push(`done:${outcome.status}`),
      onToolCall: (call) => log.push(`call:${call.callId}`),
      onReady: () => log.push("ready"),
      onError: (error) => log.push(`error:${error.message}`),
      onClose: (reason) => log.push(`close:${reason}`),
    });
  /** The automatic reply a provider starts by itself: audio, its mark and its transcript. */
  const reply = (text: string) => {
    provider?.onAudio(Buffer.from(text));
    provider?.onMark?.(`mark-${text}`);
    provider?.onTranscript?.("assistant", text, true);
  };
  const delivered = (text: string) => [`audio:${text}`, `mark:mark-${text}`, `assistant:${text}`];
  return { heldOutput, log, provider: provider!, reply, delivered };
}

const otherProviderSignals: Array<
  [label: string, signal: (provider: RealtimeVoiceBridgeCreateRequest) => void, logged: string]
> = [
  ["tool call", (p) => p.onToolCall?.({ itemId: "i", callId: "c", name: "t", args: {} }), "call:c"],
  ["response end", (p) => p.onResponseDone?.({ status: "completed" }), "done:completed"],
  [
    "event",
    (p) => p.onEvent?.({ direction: "server", type: "session.created" }),
    "event:session.created",
  ],
  ["ready", (p) => p.onReady?.(), "ready"],
  ["error", (p) => p.onError?.(new Error("lost")), "error:lost"],
  ["close", (p) => p.onClose?.("completed"), "close:completed"],
];

it("passes provider output straight through while nothing is held", () => {
  const { log, reply, delivered } = createHeldProvider();
  reply("hello");
  expect(log).toEqual(delivered("hello"));
});

it.each(otherProviderSignals)(
  "delivers held output in order before the provider's %s",
  (_label, signal, logged) => {
    const { heldOutput, log, provider, reply, delivered } = createHeldProvider();
    heldOutput.hold(1_000);
    reply("one");
    reply("two");
    expect(log).toEqual([]);
    signal(provider);
    expect(log).toEqual([...delivered("one"), ...delivered("two"), logged]);
    // The hold ended with that signal.
    reply("three");
    expect(log.slice(-3)).toEqual(delivered("three"));
  },
);

it("delivers held output at the deadline when the provider settles nothing", () => {
  const { heldOutput, log, reply, delivered } = createHeldProvider();
  heldOutput.hold(1_000);
  reply("answer");
  vi.advanceTimersByTime(999);
  expect(log).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(log).toEqual(delivered("answer"));
});

it("drops only held audio when the provider clears playback; its transcripts and marks arrive", () => {
  const { heldOutput, log, provider, reply, delivered } = createHeldProvider();
  heldOutput.hold(1_000);
  reply("one");
  reply("two");
  provider.onClearAudio("barge-in");
  expect(log).toEqual([
    "mark:mark-one",
    "assistant:one",
    "mark:mark-two",
    "assistant:two",
    "clear",
  ]);
  // The clear ended the hold: what the provider says next is not delayed, and the
  // deadline of the cleared hold delivers nothing.
  reply("next");
  vi.advanceTimersByTime(1_000);
  expect(log.slice(5)).toEqual(delivered("next"));
});

it("drops nothing by itself: settle and a later hold keep held output until the later deadline", () => {
  const { heldOutput, log, provider, reply, delivered } = createHeldProvider();
  heldOutput.hold(1_000);
  reply("first");
  heldOutput.settle();
  vi.advanceTimersByTime(500);
  heldOutput.hold(1_000);
  reply("second");
  // The person's words pass held output: they decide whether it stays held.
  provider.onTranscript?.("user", "next", true);
  vi.advanceTimersByTime(999);
  expect(log).toEqual(["user:next"]);
  vi.advanceTimersByTime(1);
  expect(log.slice(1)).toEqual([...delivered("first"), ...delivered("second")]);
});

it("stops an empty hold on settle so requested output is not delayed", () => {
  const { heldOutput, log, reply, delivered } = createHeldProvider();
  heldOutput.hold(1_000);
  heldOutput.settle();
  reply("requested");
  expect(log).toEqual(delivered("requested"));
});

it("holds the start of a reply nobody asked for, so a trailing transcript can keep it held", () => {
  const { heldOutput, log, provider, reply, delivered } = createHeldProvider(200);
  reply("automatic");
  expect(log).toEqual([]);
  // The forced consult for the transcript that arrives now extends the hold.
  heldOutput.hold(1_000);
  vi.advanceTimersByTime(999);
  expect(log).toEqual([]);
  provider.onClearAudio("barge-in");
  expect(log).toEqual(["mark:mark-automatic", "assistant:automatic", "clear"]);

  // Without a transcript the reply is only that much late, and only at its start.
  reply("unprompted");
  vi.advanceTimersByTime(199);
  expect(log).toHaveLength(3);
  vi.advanceTimersByTime(1);
  reply("and more");
  expect(log.slice(3)).toEqual([...delivered("unprompted"), ...delivered("and more")]);
});

it("does not hold the start of a reply the relay asked for", () => {
  const { heldOutput, log, provider, reply, delivered } = createHeldProvider(200);
  heldOutput.settle();
  reply("requested");
  expect(log).toEqual(delivered("requested"));
  // The request covers one reply; the next one starts after this one ended.
  reply("still requested");
  provider.onResponseDone?.({ status: "completed" });
  reply("automatic");
  expect(log).toEqual([
    ...delivered("requested"),
    ...delivered("still requested"),
    "done:completed",
  ]);
});

it("does not hold the start of a reply the provider announces as a response", () => {
  const { log, provider, reply, delivered } = createHeldProvider(200);
  provider.onEvent?.({ direction: "server", type: "response.created" });
  reply("requested");
  expect(log).toEqual(["event:response.created", ...delivered("requested")]);
  provider.onResponseDone?.({ status: "completed" });
  // Any other event says nothing about who asked.
  provider.onEvent?.({ direction: "server", type: "session.updated" });
  reply("automatic");
  expect(log.slice(5)).toEqual(["event:session.updated"]);
});
