import { expect, it, vi } from "vitest";
import type { RealtimeVoiceBridgeCreateRequest } from "../../../talk/provider-contexts.js";
import { useRelayFixtures } from "./fixture.test-support.js";
import {
  createIdleRelayProvider,
  createRelayEventRecorder,
  makeRelayTransport,
} from "./index.test-support.js";
import {
  cancelTalkRealtimeRelayTurn,
  stopTalkRealtimeRelaySession,
  submitTalkRealtimeRelayToolResult,
} from "./operations.js";

const createRelay = useRelayFixtures();

/**
 * A relay that forces a consult for every final transcript, as Talk does on request, in
 * front of a provider that answers audio by itself and continues tool results, like
 * Google Live. `continuesResults: false` models a provider that takes final results only.
 */
async function createForcedRelay({ continuesResults = true } = {}) {
  vi.useFakeTimers();
  const bridge = makeRelayTransport({
    supportsToolResultContinuation: continuesResults,
    supportsToolResultSuppression: false,
    sendUserMessage: vi.fn(),
  });
  let request: RealtimeVoiceBridgeCreateRequest | undefined;
  const { events, context } = createRelayEventRecorder();
  const { relay } = await createRelay({
    context,
    provider: createIdleRelayProvider((input) => {
      request = input;
      return bridge;
    }),
    forceAgentConsultOnFinalTranscript: true,
  });
  const payloads = (type: string) =>
    events
      .map(({ payload }) => payload as Record<string, unknown>)
      .filter((payload) => payload.type === type);
  const forcedCalls = () => payloads("toolCall").filter((payload) => payload.forced === true);
  return {
    bridge,
    provider: () => request!,
    payloads,
    forcedCalls,
    types: () => events.map(({ payload }) => (payload as { type: string }).type),
    /** What the person hears, in order. */
    heard: () =>
      payloads("audio").map(({ audioBase64 }) =>
        Buffer.from(String(audioBase64), "base64").toString(),
      ),
    say: (text: string) => request?.onTranscript?.("user", text, true),
    speak: (text: string) => request?.onAudio(Buffer.from(text)),
    providerCall: (callId: string, args: Record<string, unknown>) =>
      request?.onToolCall?.({
        itemId: `item-${callId}`,
        callId,
        name: "openclaw_agent_consult",
        args,
      }),
    providerCancels: (callId: string) =>
      request?.onEvent?.({ direction: "server", type: "tool.call.cancelled", itemId: callId }),
    /** Say something, let the provider reply by itself, and let the forced consult start. */
    async ask(text: string, automaticReply?: string) {
      request?.onTranscript?.("user", text, true);
      if (automaticReply) {
        request?.onAudio(Buffer.from(automaticReply));
      }
      await vi.advanceTimersByTimeAsync(250);
      return String(forcedCalls().at(-1)?.callId);
    },
    cancel: () => cancelTalkRealtimeRelayTurn({ relaySessionId: relay.id, connId: relay.connId }),
    stop: () => stopTalkRealtimeRelaySession({ relaySessionId: relay.id, connId: relay.connId }),
    submit: (callId: string, result: Record<string, unknown>, willContinue = false) =>
      submitTalkRealtimeRelayToolResult({
        relaySessionId: relay.id,
        connId: relay.connId,
        callId,
        result,
        options: willContinue ? { willContinue: true } : undefined,
      }),
  };
}

const working = { status: "working" };

it("keeps an automatic reply the provider then interrupts away from the person", async () => {
  const relay = await createForcedRelay();
  const callId = await relay.ask("What is the capital of France?", "Paris.");
  expect(relay.heard()).toEqual([]);

  await relay.submit(callId, working, true);
  expect(relay.bridge.sendUserMessage).toHaveBeenCalledTimes(1);
  // The checking prompt interrupts the automatic turn; the provider reports that itself.
  relay.provider().onClearAudio("barge-in");
  relay.speak("Let me check.");
  expect(relay.heard()).toEqual(["Let me check."]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(relay.heard()).toEqual(["Let me check."]);
});

type ForcedRelay = Awaited<ReturnType<typeof createForcedRelay>>;

it.each([
  [
    "the provider completes it",
    (relay: ForcedRelay) => relay.provider().onResponseDone?.({ status: "completed" }),
    [],
  ],
  ["nothing settles it in time", () => vi.advanceTimersByTimeAsync(750), []],
  [
    "the provider reconnects",
    (relay: ForcedRelay) =>
      relay.provider().onEvent?.({ direction: "client", type: "session.continuity.reset" }),
    ["clear"],
  ],
] as const)("delivers the automatic reply when %s", async (_label, settle, after) => {
  const relay = await createForcedRelay();
  await relay.ask("What is the capital of France?", "Paris.");
  expect(relay.heard()).toEqual([]);
  await settle(relay);
  expect(relay.heard()).toEqual(["Paris."]);
  // It went out before whatever the settling signal itself caused.
  const caused = relay.types().slice(relay.types().indexOf("audio") + 1);
  expect(caused).not.toContain("audio");
  expect(caused).toEqual(expect.arrayContaining([...after]));
});

it.each([
  // Nothing of the reply was played, so its caption is as old as when the provider sent it.
  ["no longer once its audio was cleared unplayed", 400, 2],
  // Played at the end of the hold, the reply can echo for as long as if it arrived then.
  ["still when its audio played late", undefined, 1],
] as const)(
  "takes the words of a held caption for an echo %s",
  async (_label, clearAfterMs, consults) => {
    const relay = await createForcedRelay();
    const reply = "The capital of France is Paris.";
    await relay.ask("What is the capital of France?", reply);
    relay.provider().onTranscript?.("assistant", reply, true);
    if (clearAfterMs !== undefined) {
      await vi.advanceTimersByTimeAsync(clearAfterMs);
      relay.provider().onClearAudio("barge-in");
    }
    // Just past the echo lookback, counted from when the provider sent the caption.
    await vi.advanceTimersByTimeAsync(12_200 - (clearAfterMs ?? 0));
    relay.say(reply);
    await vi.advanceTimersByTimeAsync(250);
    expect(relay.forcedCalls()).toHaveLength(consults);
  },
);

it.each([
  ["cancels the turn", "clear", [], (relay: ForcedRelay) => relay.cancel()],
  ["stops the session", "close", ["Paris."], (relay: ForcedRelay) => relay.stop()],
] as const)("shows a held caption before the person %s", async (_label, signal, heard, endTurn) => {
  const relay = await createForcedRelay();
  await relay.ask("What is the capital of France?", "Paris.");
  relay.provider().onTranscript?.("assistant", "Paris.", true);
  const captions = () => relay.payloads("transcript").filter(({ role }) => role === "assistant");
  expect(captions()).toEqual([]);

  void endTurn(relay);
  // Past the end of the hold: nothing is left to arrive behind the signal.
  await vi.advanceTimersByTimeAsync(900);
  expect(captions()).toHaveLength(1);
  const types = relay.types();
  expect(types.lastIndexOf("transcript")).toBeLessThan(types.indexOf(signal));
  expect(relay.heard()).toEqual(heard);
});

it("never delays or drops what the consult asks the provider to say", async () => {
  const relay = await createForcedRelay();
  const callId = await relay.ask("Can you check this?");
  await relay.submit(callId, working, true);
  relay.speak("Let me check.");
  expect(relay.heard()).toEqual(["Let me check."]);
  // An interruption that arrives now clears playback as before; it finds nothing held.
  relay.provider().onClearAudio("barge-in");
  await relay.submit(callId, { result: "checked" });
  expect(relay.bridge.sendUserMessage).toHaveBeenLastCalledWith(expect.stringContaining("checked"));
  relay.speak("It is checked.");
  expect(relay.heard()).toEqual(["Let me check.", "It is checked."]);
});

it("delivers a held answer when the consult result arrives before the provider settles", async () => {
  const relay = await createForcedRelay();
  const callId = await relay.ask("Can you check this?", "Sure.");
  await relay.submit(callId, { result: "checked" });
  relay.speak("It is checked.");
  // Order is kept: the result waits behind the automatic reply until that is settled.
  expect(relay.heard()).toEqual([]);
  relay.provider().onResponseDone?.({ status: "completed" });
  expect(relay.heard()).toEqual(["Sure.", "It is checked."]);
});

it("holds per transcript: earlier output goes out, later transcripts keep what is held", async () => {
  const relay = await createForcedRelay();
  const first = await relay.ask("What is on my calendar today?");
  await relay.submit(first, working, true);
  // Output that precedes a transcript is not held by it.
  relay.speak("Let me check.");
  relay.say("What is the capital of France?");
  relay.speak("Paris.");
  // The next transcript replaces the pending consult, as before, and restarts the deadline.
  const third = await relay.ask("And how high is the Zugspitze?", "2962 metres.");
  await vi.advanceTimersByTimeAsync(700);
  expect(relay.heard()).toEqual(["Let me check."]);
  expect(relay.forcedCalls().map(({ args }) => (args as { question: string }).question)).toEqual([
    "What is on my calendar today?",
    "And how high is the Zugspitze?",
  ]);
  await relay.submit(third, working, true);
  relay.provider().onClearAudio("barge-in");
  expect(relay.heard()).toEqual(["Let me check."]);
});

it("holds an automatic reply whose first audio precedes the person's transcript", async () => {
  const relay = await createForcedRelay();
  relay.provider().onTranscript?.("user", "What is", false);
  relay.speak("Paris.");
  await vi.advanceTimersByTimeAsync(150);
  const callId = await relay.ask("What is the capital of France?");
  expect(relay.heard()).toEqual([]);
  await relay.submit(callId, working, true);
  relay.provider().onClearAudio("barge-in");
  relay.speak("Let me check.");
  expect(relay.heard()).toEqual(["Let me check."]);
});

it("delays a reply nobody asked for only at its start when no final transcript follows", async () => {
  const relay = await createForcedRelay();
  relay.provider().onTranscript?.("user", "Hi", false);
  relay.speak("Hello");
  await vi.advanceTimersByTimeAsync(199);
  expect(relay.heard()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  relay.speak("there.");
  expect(relay.heard()).toEqual(["Hello", "there."]);
});

it.each([
  {
    label: "shows the transcript of an answer the provider cancels for a newer question",
    cancelled: true,
  },
  { label: "delivers an answer that a newer question's hold caught", cancelled: false },
])("$label", async ({ cancelled }) => {
  const relay = await createForcedRelay();
  const first = await relay.ask("What is on my calendar today?");
  await relay.submit(first, { result: "two meetings" });
  relay.say("And how is the weather tomorrow?");
  relay.speak("Two meetings.");
  relay.provider().onTranscript?.("assistant", "Two meetings.", true);
  if (cancelled) {
    // A client flushes cancelled audio unplayed, so only that audio stays behind.
    relay.provider().onClearAudio("barge-in");
  } else {
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(relay.heard()).toEqual(cancelled ? [] : ["Two meetings."]);
  expect(relay.payloads("transcript")).toContainEqual(
    expect.objectContaining({ role: "assistant", text: "Two meetings." }),
  );
});

it("starts the pending consult once for a reworded provider call, under the person's words", async () => {
  const relay = await createForcedRelay();
  const transcript = "Can you remind me what I planned for this weekend?";
  relay.say(transcript);
  relay.speak("One moment.");
  relay.providerCall("call-1", { question: "What are my plans for this weekend?" });
  // The provider's own filler goes out with its call.
  expect(relay.heard()).toEqual(["One moment."]);
  await vi.advanceTimersByTimeAsync(250);
  expect(relay.payloads("toolCall")).toMatchObject([
    { forced: true, args: { question: transcript } },
  ]);
  expect(relay.bridge.handleBargeIn).not.toHaveBeenCalled();
  expect(relay.bridge.submitToolResult).toHaveBeenLastCalledWith(
    "call-1",
    expect.objectContaining(working),
    {
      willContinue: true,
    },
  );

  const callId = String(relay.forcedCalls()[0]?.callId);
  await relay.submit(callId, working, true);
  await relay.submit(callId, { result: "hiking" });
  // The call speaks for the consult: no checking prompt, no second answer.
  expect(relay.bridge.sendUserMessage).not.toHaveBeenCalled();
  expect(relay.bridge.submitToolResult).toHaveBeenLastCalledWith(
    "call-1",
    { result: "hiking" },
    undefined,
  );
});

it.each([
  { label: "a made-up question", args: { question: "Awaiting the user's specific request." } },
  { label: "no question", args: {} },
])("joins a provider call with $label to the running consult", async ({ args }) => {
  const relay = await createForcedRelay();
  const callId = await relay.ask("Can you check this?");
  await relay.submit(callId, working, true);
  relay.providerCall("late-call", args);
  // A repeated tool event changes nothing.
  relay.providerCall("late-call", args);
  expect(relay.payloads("toolCall")).toHaveLength(1);
  await relay.submit(callId, { result: "checked" });
  expect(relay.bridge.submitToolResult).toHaveBeenLastCalledWith(
    "late-call",
    { result: "checked" },
    undefined,
  );
  expect(relay.bridge.sendUserMessage).toHaveBeenCalledTimes(1);
});

it("answers through the consult when the provider cancels a call that only joined it", async () => {
  const relay = await createForcedRelay();
  const callId = await relay.ask("Can you check this?");
  relay.providerCall("joined-call", { question: "Check OpenClaw status." });
  relay.providerCancels("joined-call");
  expect(relay.payloads("toolCallCancelled")).toEqual([]);
  await relay.submit(callId, { result: "checked" });
  expect(relay.bridge.sendUserMessage).toHaveBeenCalledWith(expect.stringContaining("checked"));
  expect(relay.bridge.submitToolResult).not.toHaveBeenCalledWith(
    "joined-call",
    { result: "checked" },
    undefined,
  );
});

it("still cancels the consult when the provider cancels a call that asked the person's question", async () => {
  const relay = await createForcedRelay();
  const callId = await relay.ask("Can you check this?");
  relay.providerCall("same-call", { question: "Can you check this?" });
  relay.providerCancels("same-call");
  expect(relay.payloads("toolCallCancelled")).toMatchObject([{ callId }]);
});

it("joins a reworded call to the newest question and still answers the older one", async () => {
  const relay = await createForcedRelay();
  const first = await relay.ask("What is on my calendar today?");
  relay.say("And how is the weather tomorrow?");
  relay.providerCall("call-1", { question: "Weather forecast." });
  const second = String(relay.forcedCalls()[1]?.callId);
  await vi.advanceTimersByTimeAsync(250);
  expect(relay.forcedCalls()).toHaveLength(2);

  await relay.submit(first, { result: "two meetings" });
  expect(relay.bridge.sendUserMessage).toHaveBeenLastCalledWith(
    expect.stringContaining("two meetings"),
  );
  await relay.submit(second, { result: "sunny" });
  expect(relay.bridge.submitToolResult).toHaveBeenLastCalledWith(
    "call-1",
    { result: "sunny" },
    undefined,
  );
});

it("submits one result object to every provider call of a consult, which Google Live speaks once", async () => {
  const relay = await createForcedRelay();
  const callId = await relay.ask("Can you check this?");
  relay.providerCall("first", { question: "check this" });
  relay.providerCall("repeated", { question: "Please check" });
  await relay.submit(callId, { result: "checked" });
  const finals = vi
    .mocked(relay.bridge.submitToolResult)
    .mock.calls.filter(([, , options]) => !options?.willContinue);
  expect(finals.map(([providerCallId]) => providerCallId)).toEqual(["first", "repeated"]);
  expect(finals[1]?.[1]).toBe(finals[0]?.[1]);
});

it("keeps a replayed joined call with its consult, so a newer question still gets its answer", async () => {
  const relay = await createForcedRelay();
  const first = await relay.ask("What is on my calendar today?");
  relay.providerCall("call-1", { question: "Calendar entries." });
  const second = await relay.ask("And how is the weather tomorrow?");
  relay.providerCall("call-1", { question: "Calendar entries." });

  await relay.submit(first, { result: "two meetings" });
  expect(relay.bridge.submitToolResult).toHaveBeenLastCalledWith(
    "call-1",
    { result: "two meetings" },
    undefined,
  );
  await relay.submit(second, { result: "sunny" });
  expect(relay.bridge.sendUserMessage).toHaveBeenLastCalledWith(expect.stringContaining("sunny"));
});

it("keeps a consult for the transcript of speech a joined call already paraphrased", async () => {
  const relay = await createForcedRelay();
  const first = await relay.ask("What is on my calendar today?");
  relay.providerCall("call-1", { question: "And how is the weather tomorrow?" });
  const second = await relay.ask("And how is the weather tomorrow?");
  expect(second).not.toBe(first);
  expect(relay.forcedCalls()).toHaveLength(2);
});

it("runs a provider call as its own consult when no forced consult is open", async () => {
  const relay = await createForcedRelay();
  const callId = await relay.ask("Can you check this?");
  await relay.submit(callId, { result: "checked" });
  relay.providerCall("own-call", { question: "What time is it in Tokyo?" });
  expect(relay.payloads("toolCall").at(-1)).toMatchObject({
    callId: "own-call",
    args: { question: "What time is it in Tokyo?" },
  });
  expect(relay.payloads("toolCall").at(-1)).not.toHaveProperty("forced");
});

it("still prompts for a filler when the joined call cannot take a working result", async () => {
  const relay = await createForcedRelay({ continuesResults: false });
  const callId = await relay.ask("Can you check this?");
  relay.providerCall("call-1", { question: "Check OpenClaw status." });
  await relay.submit(callId, working, true);
  expect(relay.bridge.sendUserMessage).toHaveBeenCalledTimes(1);
});
