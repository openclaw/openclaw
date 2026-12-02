import { expect, it, vi } from "vitest";
import type { RealtimeVoiceBridgeCreateRequest } from "../../../talk/provider-contexts.js";
import { useRelayFixtures } from "./fixture.test-support.js";
import {
  createIdleRelayProvider,
  createRelayEventRecorder,
  ensureActiveRelayTurnId,
  makeRelayTransport,
} from "./index.test-support.js";
import { submitTalkRealtimeRelayToolResult } from "./operations.js";

const createRelay = useRelayFixtures();

/**
 * A relay that forces a consult for every final transcript, in front of a provider that
 * continues tool results like Google Live, or takes final results only.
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
  return {
    id: relay.id,
    bridge,
    provider: () => request!,
    payloads,
    /** Consults the client was asked to run: `forced` ones carry the person's words. */
    consults: () => payloads("toolCall").map(({ forced, args }) => ({ forced, args })),
    say: (text: string, final = true) => request?.onTranscript?.("user", text, final),
    providerCall: (callId: string, question?: string) =>
      request?.onToolCall?.({
        itemId: `item-${callId}`,
        callId,
        name: "openclaw_agent_consult",
        args: question ? { question } : {},
      }),
    providerCancels: (callId: string) =>
      request?.onEvent?.({ direction: "server", type: "tool.call.cancelled", itemId: callId }),
    /**
     * Say something and let the forced consult start. Returns its call id. With `call`, the
     * provider calls the consult tool itself before the forced consult starts.
     */
    async ask(text: string, call?: { id: string; question?: string }) {
      request?.onTranscript?.("user", text, true);
      if (call) {
        request?.onToolCall?.({
          itemId: `item-${call.id}`,
          callId: call.id,
          name: "openclaw_agent_consult",
          args: call.question ? { question: call.question } : {},
        });
      }
      await vi.advanceTimersByTimeAsync(250);
      return String(payloads("toolCall").findLast(({ forced }) => forced === true)?.callId);
    },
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
type ForcedRelay = Awaited<ReturnType<typeof createForcedRelay>>;

const working = { status: "working" };
const ASKED = "Can you remind me what I planned for this weekend?";
const REWORDED = "What are my plans for this weekend?";
const forced = (question: string) => ({
  forced: true,
  args: expect.objectContaining({ question }),
});
const own = (question: string) => ({ forced: undefined, args: { question } });

it("runs one consult, under the person's words, for a reworded call before the forced one starts", async () => {
  const relay = await createForcedRelay();
  const callId = await relay.ask(ASKED, { id: "call-1", question: REWORDED });
  expect(relay.consults()).toEqual([forced(ASKED)]);
  // The model waits for its call; nothing of its own is interrupted.
  expect(relay.bridge.handleBargeIn).not.toHaveBeenCalled();
  expect(relay.bridge.submitToolResult).toHaveBeenLastCalledWith(
    "call-1",
    expect.objectContaining(working),
    { willContinue: true },
  );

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

const OTHER = "What time is it in Tokyo?";
it.each([
  [
    "the forced consult already started",
    () => vi.advanceTimersByTimeAsync(250),
    [forced(ASKED), own(OTHER)],
  ],
  [
    "the person has started to speak again",
    (relay: ForcedRelay) => relay.say("And", false),
    [own(OTHER), forced(ASKED)],
  ],
  [
    "the provider session was reset",
    (relay: ForcedRelay) => {
      relay.provider().onEvent?.({ direction: "client", type: "session.continuity.reset" });
      ensureActiveRelayTurnId(relay.id);
    },
    [own(OTHER)],
  ],
] as const)("runs a provider call as its own consult when %s", async (_case, before, consults) => {
  const relay = await createForcedRelay();
  relay.say(ASKED);
  await before(relay);
  relay.providerCall("own-call", OTHER);
  await vi.advanceTimersByTimeAsync(250);
  expect(relay.consults()).toEqual(consults);
});

it("gives two questions in quick succession a consult each and an answer each", async () => {
  const relay = await createForcedRelay();
  const first = await relay.ask("What is on my calendar today?");
  const second = await relay.ask("And how is the weather tomorrow?", {
    id: "call-1",
    question: "Weather forecast.",
  });
  expect(relay.consults()).toEqual([
    forced("What is on my calendar today?"),
    forced("And how is the weather tomorrow?"),
  ]);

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

it("still forces a consult for a transcript that matches what a riding call asked", async () => {
  const relay = await createForcedRelay();
  await relay.ask("What is on my calendar today?", {
    id: "call-1",
    question: "And how is the weather tomorrow?",
  });
  await relay.ask("And how is the weather tomorrow?");
  expect(relay.consults()).toEqual([
    forced("What is on my calendar today?"),
    forced("And how is the weather tomorrow?"),
  ]);
});

it("answers through the consult when the provider cancels a call that only rode along", async () => {
  const relay = await createForcedRelay();
  const callId = await relay.ask(ASKED, { id: "riding-call", question: REWORDED });
  relay.providerCancels("riding-call");
  expect(relay.payloads("toolCallCancelled")).toEqual([]);
  await relay.submit(callId, { result: "hiking" });
  expect(relay.bridge.sendUserMessage).toHaveBeenCalledWith(expect.stringContaining("hiking"));
  expect(relay.bridge.submitToolResult).not.toHaveBeenCalledWith(
    "riding-call",
    { result: "hiking" },
    undefined,
  );
});

it("still cancels the consult when the provider cancels a call in the person's own words", async () => {
  const relay = await createForcedRelay();
  const callId = await relay.ask(ASKED);
  relay.providerCall("same-call", ASKED);
  relay.providerCancels("same-call");
  expect(relay.payloads("toolCallCancelled")).toMatchObject([{ callId }]);
});

it("still prompts for a filler when a call in the person's own words joins the started consult", async () => {
  const relay = await createForcedRelay();
  const callId = await relay.ask(ASKED);
  relay.providerCall("same-call", ASKED);
  await relay.submit(callId, working, true);
  expect(relay.bridge.sendUserMessage).toHaveBeenCalledTimes(1);
});

it("still prompts for a filler when the riding call cannot take a working result", async () => {
  const relay = await createForcedRelay({ continuesResults: false });
  const callId = await relay.ask(ASKED, { id: "call-1", question: REWORDED });
  await relay.submit(callId, working, true);
  expect(relay.bridge.sendUserMessage).toHaveBeenCalledTimes(1);
});
