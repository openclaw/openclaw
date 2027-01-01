import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { emitSessionIdentityMutation } from "../../../sessions/session-lifecycle-events.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../../../talk/agent-consult-tool.js";
import type { RealtimeVoiceBridgeCreateRequest } from "../../../talk/provider-contexts.js";
import type { RealtimeVoiceBridge } from "../../../talk/provider-types.js";
import { useRelayFixtures } from "./fixture.test-support.js";
import { createIdleRelayProvider, makeRelayTransport } from "./index.test-support.js";
import {
  cancelTalkRealtimeRelayTurn,
  sendTalkRealtimeRelayAudio,
  steerTalkRealtimeRelayAgentRun,
  submitTalkRealtimeRelayToolResult,
} from "./operations.js";
import { relaySessions } from "./state.js";

const QUESTION = "When does my train leave tomorrow?";
const OWNERLESS = "Realtime provider output has no live response owner.";

describe("talk realtime relay responses without response.created", () => {
  const createRelay = useRelayFixtures();
  beforeEach(() => vi.useFakeTimers());

  async function createFixture(
    overrides: Partial<RealtimeVoiceBridge> = {},
    forceAgentConsultOnFinalTranscript = false,
    cfg: OpenClawConfig = {},
  ) {
    let captured: RealtimeVoiceBridgeCreateRequest | undefined;
    const broadcastToConnIds = vi.fn<(event: string, payload: Record<string, unknown>) => void>();
    const { relaySessionId } = await createRelay({
      cfg,
      context: { broadcastToConnIds, broadcast: vi.fn(), logGateway: { warn: vi.fn() } } as never,
      provider: createIdleRelayProvider((request) => {
        captured = request;
        return makeRelayTransport(overrides);
      }),
      forceAgentConsultOnFinalTranscript,
    });
    if (!captured) {
      throw new Error("expected the relay to create its bridge");
    }
    const request = captured;
    const target = { relaySessionId, connId: "conn-1" };
    const payloads = (type: string) =>
      broadcastToConnIds.mock.calls
        .map(([, payload]) => payload)
        .filter((payload) => payload.type === type);
    return {
      request,
      target,
      payloads,
      turn: () => relaySessions.get(relaySessionId)?.harness.talk.activeTurnId,
      alive: () => relaySessions.has(relaySessionId),
      async completeFirstResponse() {
        await sendTalkRealtimeRelayAudio({ ...target, audioBase64: "AQI=" });
        const turnId = relaySessions.get(relaySessionId)?.harness.talk.activeTurnId;
        request.onAudio(Buffer.from("first answer"));
        request.onResponseDone?.({ status: "completed" });
        return turnId;
      },
    };
  }

  const outputs = {
    audio: (request: RealtimeVoiceBridgeCreateRequest) => request.onAudio(Buffer.from("follow-up")),
    transcript: (request: RealtimeVoiceBridgeCreateRequest) =>
      request.onTranscript?.("assistant", "Still checking.", false),
    toolCall: (request: RealtimeVoiceBridgeCreateRequest) =>
      request.onToolCall?.({ itemId: "call-1", callId: "call-1", name: "lookup", args: {} }),
  };

  it.each(["audio", "transcript", "toolCall"] as const)(
    "starts a turn for provider-initiated %s after the previous response completed",
    async (output) => {
      const f = await createFixture({ announcesResponseStart: false });
      const firstTurnId = await f.completeFirstResponse();
      expect(firstTurnId).toEqual(expect.any(String));
      expect(f.turn()).toBeUndefined();

      outputs[output](f.request);

      expect(f.payloads("error")).toEqual([]);
      expect(f.alive()).toBe(true);
      const turnId = f.turn();
      expect(turnId).toEqual(expect.any(String));
      expect(turnId).not.toBe(firstTurnId);
      expect(f.payloads(output).at(-1)).toMatchObject({ talkEvent: { turnId } });

      f.request.onResponseDone?.({ status: "completed" });
      expect(f.turn()).toBeUndefined();
      expect(f.payloads("error")).toEqual([]);
    },
  );

  it("keeps the session through a filler spoken after the turn ended while a tool call is pending", async () => {
    const transport = makeRelayTransport({ announcesResponseStart: false });
    const f = await createFixture(transport);
    await sendTalkRealtimeRelayAudio({ ...f.target, audioBase64: "AQI=" });
    const questionTurnId = f.turn();
    outputs.toolCall(f.request);
    const callId = f.payloads("toolCall").at(-1)?.callId as string;
    f.request.onResponseDone?.({ status: "completed" });
    expect(f.turn()).toBeUndefined();

    f.request.onTranscript?.("assistant", "Still checking.", true);
    outputs.audio(f.request);
    const fillerTurnId = f.turn();
    expect(fillerTurnId).not.toBe(questionTurnId);
    f.request.onResponseDone?.({ status: "completed" });

    await submitTalkRealtimeRelayToolResult({
      ...f.target,
      callId,
      result: { answer: "Canberra" },
    });
    expect(transport.submitToolResult.mock.calls.at(-1)?.slice(0, 2)).toEqual([
      "call-1",
      { answer: "Canberra" },
    ]);
    f.request.onAudio(Buffer.from("the answer"));
    f.request.onResponseDone?.({ status: "completed" });

    await sendTalkRealtimeRelayAudio({ ...f.target, audioBase64: "AQI=" });
    f.request.onAudio(Buffer.from("next answer"));

    expect(f.payloads("error")).toEqual([]);
    expect(f.alive()).toBe(true);
    expect(f.payloads("audio")).toHaveLength(3);
    expect(f.payloads("audio").at(-1)).toMatchObject({ talkEvent: { turnId: f.turn() } });
  });

  it("still closes the session for ownerless output from a provider that announces responses", async () => {
    const f = await createFixture();
    await f.completeFirstResponse();

    f.request.onAudio(Buffer.from("unannounced"));

    expect(f.payloads("error")).toEqual([expect.objectContaining({ message: OWNERLESS })]);
    expect(f.alive()).toBe(false);
    expect(f.payloads("audio")).toHaveLength(1);
  });

  it("keeps a cancelled response fenced until its terminal before admitting new output", async () => {
    const f = await createFixture({ announcesResponseStart: false });
    await sendTalkRealtimeRelayAudio({ ...f.target, audioBase64: "AQI=" });
    f.request.onAudio(Buffer.from("answer"));
    const cancelledTurnId = f.turn();
    const cancellation = cancelTalkRealtimeRelayTurn({ ...f.target, turnId: cancelledTurnId! });

    f.request.onAudio(Buffer.from("cancelled tail"));
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(cancellation).resolves.toMatchObject({ status: "applied" });
    f.request.onAudio(Buffer.from("cancelled tail after the deadline"));
    f.request.onTranscript?.("assistant", "cancelled words", false);

    expect(f.payloads("audio")).toHaveLength(1);
    expect(f.payloads("transcript")).toEqual([]);
    expect(f.turn()).toBeUndefined();
    expect(f.payloads("error")).toEqual([]);

    f.request.onResponseDone?.({ status: "cancelled" });
    f.request.onAudio(Buffer.from("next response"));

    expect(f.payloads("audio")).toHaveLength(2);
    expect(f.turn()).not.toBe(cancelledTurnId);
    expect(f.payloads("audio").at(-1)).toMatchObject({ talkEvent: { turnId: f.turn() } });
    expect(f.payloads("error")).toEqual([]);
    expect(f.alive()).toBe(true);
  });

  async function createConsultFixture(
    overrides: Partial<RealtimeVoiceBridge>,
    cfg?: OpenClawConfig,
  ) {
    const sendUserMessage = vi.fn<(text: string) => void>();
    const f = await createFixture(
      { supportsToolResultContinuation: true, ...overrides, sendUserMessage },
      true,
      cfg,
    );
    const ask = async (id: string) => {
      await sendTalkRealtimeRelayAudio({ ...f.target, audioBase64: "AQI=" });
      f.request.onTranscript?.("user", QUESTION, true);
      f.request.onToolCall?.({
        itemId: id,
        callId: id,
        name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
        args: { question: "Departure time of the booked rail trip" },
      });
      f.request.onResponseDone?.({ status: "completed" });
      await vi.advanceTimersByTimeAsync(200);
      const forced = f.payloads("toolCall").findLast((payload) => payload.forced === true);
      return (text: string, options?: { willContinue: true }) =>
        submitTalkRealtimeRelayToolResult({
          ...f.target,
          callId: String(forced?.callId),
          result: options ? { status: text } : { result: text },
          options,
        });
    };
    return { ...f, ask, sent: () => sendUserMessage.mock.calls.map(([text]) => text) };
  }

  it.each([
    { label: "until Google Live has finished speaking", announcesResponseStart: false, held: true },
    { label: "not at all for other providers", announcesResponseStart: undefined, held: false },
  ] as const)("holds a second answer back $label", async ({ announcesResponseStart, held }) => {
    const f = await createConsultFixture({ announcesResponseStart });
    const answer = await f.ask("call-1");
    f.request.onAudio(Buffer.from("first answer"));

    await answer("Platform four");
    expect(f.sent()).toHaveLength(held ? 0 : 1);

    f.request.onResponseDone?.({ status: "completed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent()).toEqual([expect.stringContaining("Platform four")]);
  });

  it("does not announce a check while Google Live is already speaking", async () => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    const answer = await f.ask("call-1");
    f.request.onAudio(Buffer.from("one moment"));
    await answer("working", { willContinue: true });

    f.request.onResponseDone?.({ status: "completed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent()).toEqual([]);
  });

  it.each([
    { label: "queued during the current reply", repliesBeforeAnswer: 2 },
    { label: "not audible yet", repliesBeforeAnswer: 1 },
  ])("lets Google Live speak a tool result that is $label first", async (scenario) => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    const answer = await f.ask("call-1");
    const native = f.payloads("toolCall").findLast((payload) => payload.forced !== true);
    if (scenario.repliesBeforeAnswer === 2) {
      f.request.onAudio(Buffer.from("current reply"));
    }
    await submitTalkRealtimeRelayToolResult({
      ...f.target,
      callId: String(native?.callId),
      result: { result: "Aunt May collects the children" },
    });
    await answer("Platform four");

    for (let reply = 0; reply < scenario.repliesBeforeAnswer; reply += 1) {
      await vi.advanceTimersByTimeAsync(0);
      expect(f.sent()).toEqual([]);
      f.request.onAudio(Buffer.from("reply"));
      f.request.onResponseDone?.({ status: "completed" });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent()).toEqual([expect.stringContaining("Platform four")]);
  });

  it("drops a held answer on Stop and lets Google Live ask the same question at once", async () => {
    const submitToolResult = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
    const f = await createConsultFixture({ announcesResponseStart: false, submitToolResult });
    const answer = await f.ask("call-1");
    f.request.onAudio(Buffer.from("first answer"));
    await answer("Platform four");

    const stopped = cancelTalkRealtimeRelayTurn({ ...f.target, turnId: f.turn()! });
    f.request.onResponseDone?.({ status: "cancelled" });
    await stopped;
    await sendTalkRealtimeRelayAudio({ ...f.target, audioBase64: "AQI=" });
    f.request.onToolCall?.({
      itemId: "call-2",
      callId: "call-2",
      name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
      args: { question: QUESTION },
    });
    f.request.onTranscript?.("user", QUESTION, true);
    await vi.advanceTimersByTimeAsync(200);
    await submitTalkRealtimeRelayToolResult({
      ...f.target,
      callId: String(f.payloads("toolCall").at(-1)?.callId),
      result: { result: "Platform five" },
    });

    expect(f.sent()).toEqual([]);
    expect(submitToolResult.mock.calls.at(-1)).toEqual([
      "call-2",
      { result: "Platform five" },
      undefined,
    ]);
  });

  it.each([
    { cause: "interruption" },
    { cause: "answer that already covered a tool result" },
    { cause: "interruption", waitMs: 2_000 },
    { cause: "interruption", waitMs: 20_000 },
  ])(
    "speaks a held answer when no reply follows an $cause (configured wait: $waitMs)",
    async ({ cause, waitMs }) => {
      const f = await createConsultFixture(
        { announcesResponseStart: false },
        waitMs ? { timeouts: { "gateway.talk-reply-start": waitMs } } : undefined,
      );
      const answer = await f.ask("call-1");
      const native = f.payloads("toolCall").findLast((payload) => payload.forced !== true);
      f.request.onAudio(Buffer.from("current reply"));
      if (cause === "interruption") {
        f.request.onClearAudio("barge-in");
      } else {
        await submitTalkRealtimeRelayToolResult({
          ...f.target,
          callId: String(native?.callId),
          result: { result: "Aunt May collects the children" },
        });
      }
      await answer("Platform four");
      f.request.onResponseDone?.({ status: cause === "interruption" ? "cancelled" : "completed" });

      await vi.advanceTimersByTimeAsync((waitMs ?? 8_000) - 1);
      expect(f.sent()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.sent()).toEqual([expect.stringContaining("Platform four")]);
    },
  );

  it("restarts the wait when a tool result arrives shortly before it ends", async () => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    const answer = await f.ask("call-1");
    const native = f.payloads("toolCall").findLast((payload) => payload.forced !== true);
    f.request.onAudio(Buffer.from("current reply"));
    f.request.onClearAudio("barge-in");
    await answer("Platform four");
    f.request.onResponseDone?.({ status: "cancelled" });

    await vi.advanceTimersByTimeAsync(7_900);
    await submitTalkRealtimeRelayToolResult({
      ...f.target,
      callId: String(native?.callId),
      result: { result: "Aunt May collects the children" },
    });
    await vi.advanceTimersByTimeAsync(7_999);
    expect(f.sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.sent()).toEqual([expect.stringContaining("Platform four")]);
  });

  it.each(["before", "after"] as const)(
    "speaks the next answer when a stopped one is confirmed %s the next question starts",
    async (confirmed) => {
      const f = await createConsultFixture({ announcesResponseStart: false });
      const answer = await f.ask("call-1");
      await answer("Platform four");
      f.request.onAudio(Buffer.from("first answer"));
      const stoppedTurnId = f.turn()!;
      const stopped = cancelTalkRealtimeRelayTurn({ ...f.target, turnId: stoppedTurnId });
      if (confirmed === "before") {
        f.request.onResponseDone?.({ status: "cancelled" });
      }
      await vi.advanceTimersByTimeAsync(1_000);
      await stopped;
      await sendTalkRealtimeRelayAudio({ ...f.target, audioBase64: "AQI=" });
      const nextTurnId = f.turn();
      expect(nextTurnId).not.toBe(stoppedTurnId);
      if (confirmed === "after") {
        f.request.onResponseDone?.({ status: "cancelled" });
      }
      expect(f.turn()).toBe(nextTurnId);

      const nextAnswer = await f.ask("call-2");
      expect(f.payloads("audioDone").at(-1)).toMatchObject({
        talkEvent: { type: "turn.ended", turnId: nextTurnId },
      });
      await nextAnswer("Platform five");
      expect(f.sent()).toEqual([
        expect.stringContaining("Platform four"),
        expect.stringContaining("Platform five"),
      ]);
    },
  );

  it.each([
    { said: "Mhm.", spoken: [expect.stringContaining("Platform four")] },
    { said: "Stop.", spoken: [] },
  ])("waits for the reply to an interrupting $said", async ({ said, spoken }) => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    const answer = await f.ask("call-1");
    f.request.onAudio(Buffer.from("first answer"));
    await answer("Platform four");

    f.request.onClearAudio("barge-in");
    f.request.onResponseDone?.({ status: "cancelled" });
    await sendTalkRealtimeRelayAudio({ ...f.target, audioBase64: "AQI=" });
    f.request.onTranscript?.("user", said, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent()).toEqual([]);

    f.request.onAudio(Buffer.from("reply"));
    f.request.onResponseDone?.({ status: "completed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent()).toEqual(spoken);
  });

  it.each([
    { label: "after the resumed reply ends", resumes: true },
    { label: "after the wait when the reply was lost", resumes: false },
  ])("keeps a held answer through a resumed connection and speaks it $label", async (scenario) => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    const answer = await f.ask("call-1");
    f.request.onAudio(Buffer.from("first answer"));
    await answer("Platform four");

    f.request.onReady?.();
    await vi.advanceTimersByTimeAsync(7_999);
    expect(f.sent()).toEqual([]);
    if (scenario.resumes) {
      f.request.onAudio(Buffer.from("rest of the first answer"));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(f.sent()).toEqual([]);
      f.request.onResponseDone?.({ status: "completed" });
    }
    await vi.advanceTimersByTimeAsync(1);
    expect(f.sent()).toEqual([expect.stringContaining("Platform four")]);
  });

  it("lets a tool result be answered first when the connection resumes", async () => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    const answer = await f.ask("call-1");
    const native = f.payloads("toolCall").findLast((payload) => payload.forced !== true);
    await submitTalkRealtimeRelayToolResult({
      ...f.target,
      callId: String(native?.callId),
      result: { result: "Aunt May collects the children" },
    });
    await answer("Platform four");

    f.request.onReady?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent()).toEqual([]);
    f.request.onAudio(Buffer.from("reply to the tool result"));
    f.request.onResponseDone?.({ status: "completed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent()).toEqual([expect.stringContaining("Platform four")]);
  });

  it.each([
    { reason: "barge-in", confirmed: true, spoken: [expect.stringContaining("Platform four")] },
    { reason: "barge-in", confirmed: false, spoken: [expect.stringContaining("Platform four")] },
    { reason: "user", confirmed: true, spoken: [] },
  ])(
    "handles a held answer when the client cancels with $reason (confirmed in time: $confirmed)",
    async ({ reason, confirmed, spoken }) => {
      const f = await createConsultFixture({ announcesResponseStart: false });
      const answer = await f.ask("call-1");
      f.request.onAudio(Buffer.from("first answer"));
      await answer("Platform four");

      const cancelled = cancelTalkRealtimeRelayTurn({ ...f.target, turnId: f.turn()!, reason });
      if (!confirmed) {
        await vi.advanceTimersByTimeAsync(1_500);
      }
      f.request.onResponseDone?.({ status: "cancelled" });
      await cancelled;
      await sendTalkRealtimeRelayAudio({ ...f.target, audioBase64: "AQI=" });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.sent()).toEqual([]);

      f.request.onAudio(Buffer.from("reply to the interruption"));
      f.request.onResponseDone?.({ status: "completed" });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.sent()).toEqual(spoken);
    },
  );

  it.each([
    { reason: "user", status: "idle", spoken: [] },
    { reason: "user", status: "stale", spoken: [] },
    { reason: "barge-in", status: "idle", spoken: [expect.stringContaining("Platform four")] },
  ])(
    "applies a $reason cancel between two replies to the held answer ($status)",
    async (scenario) => {
      const f = await createConsultFixture({ announcesResponseStart: false });
      const answer = await f.ask("call-1");
      const native = f.payloads("toolCall").findLast((payload) => payload.forced !== true);
      f.request.onAudio(Buffer.from("current reply"));
      const heardTurnId = f.turn()!;
      await submitTalkRealtimeRelayToolResult({
        ...f.target,
        callId: String(native?.callId),
        result: { result: "Aunt May collects the children" },
      });
      await answer("Platform four");
      f.request.onResponseDone?.({ status: "completed" });
      if (scenario.status === "stale") {
        relaySessions
          .get(f.target.relaySessionId)
          ?.harness.talk.startTurn({ turnId: "microphone-turn" });
      }

      await expect(
        cancelTalkRealtimeRelayTurn({
          ...f.target,
          turnId: heardTurnId,
          reason: scenario.reason,
        }),
      ).resolves.toEqual({ status: scenario.status });
      await vi.advanceTimersByTimeAsync(8_000);
      expect(f.sent()).toEqual(scenario.spoken);
    },
  );

  it("keeps a held answer when the connection resumes before a cancel is confirmed", async () => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    const answer = await f.ask("call-1");
    f.request.onAudio(Buffer.from("first answer"));
    await answer("Platform four");
    const cancelled = cancelTalkRealtimeRelayTurn({
      ...f.target,
      turnId: f.turn()!,
      reason: "barge-in",
    });
    await vi.advanceTimersByTimeAsync(1_500);
    await cancelled;

    f.request.onReady?.();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(f.sent()).toEqual([]);
    f.request.onResponseDone?.({ status: "cancelled" });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(f.sent()).toEqual([expect.stringContaining("Platform four")]);
  });

  it("restarts the wait when a tool result follows a resumed connection", async () => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    const answer = await f.ask("call-1");
    const native = f.payloads("toolCall").findLast((payload) => payload.forced !== true);
    f.request.onAudio(Buffer.from("first answer"));
    await answer("Platform four");
    f.request.onReady?.();
    await vi.advanceTimersByTimeAsync(7_900);
    await submitTalkRealtimeRelayToolResult({
      ...f.target,
      callId: String(native?.callId),
      result: { result: "Aunt May collects the children" },
    });
    await vi.advanceTimersByTimeAsync(7_999);
    expect(f.sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.sent()).toEqual([expect.stringContaining("Platform four")]);
    expect(relaySessions.get(f.target.relaySessionId)?.outputOwnership.phase).toBe("unowned");
  });

  it("drops an answer kept through an interruption when the conversation is lost", async () => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    const answer = await f.ask("call-1");
    f.request.onAudio(Buffer.from("first answer"));
    await answer("Platform four");
    const cancelled = cancelTalkRealtimeRelayTurn({
      ...f.target,
      turnId: f.turn()!,
      reason: "barge-in",
    });
    f.request.onResponseDone?.({ status: "cancelled" });
    await cancelled;

    f.request.onEvent?.({ direction: "client", type: "session.continuity.reset" });
    f.request.onReady?.();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(f.sent()).toEqual([]);
  });

  it("keeps a cancelled reply fenced when the wait of a resumed connection ends", async () => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    f.request.onAudio(Buffer.from("current reply"));
    f.request.onReady?.();
    await vi.advanceTimersByTimeAsync(7_900);
    const cancelled = cancelTalkRealtimeRelayTurn({
      ...f.target,
      turnId: f.turn()!,
      reason: "user",
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(relaySessions.get(f.target.relaySessionId)?.outputOwnership.phase).toBe("cancelling");
    f.request.onResponseDone?.({ status: "cancelled" });
    await cancelled;
  });

  it.each(["chat reset", "cancel control"])("drops a held answer on a %s", async (trigger) => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    const answer = await f.ask("call-1");
    f.request.onAudio(Buffer.from("current reply"));
    await answer("Platform four");
    if (trigger === "chat reset") {
      const identity = { sessionId: "session-1", sessionKeys: ["agent:main:main"] };
      emitSessionIdentityMutation({
        agentId: "main",
        databaseIdentity: "test",
        kind: "reset",
        previous: identity,
        current: identity,
      });
    } else {
      await steerTalkRealtimeRelayAgentRun({ ...f.target, text: "cancel that", mode: "cancel" });
    }
    f.request.onResponseDone?.({ status: "completed" });
    await vi.advanceTimersByTimeAsync(8_000);
    expect(f.sent()).toEqual([]);
  });

  it("drops a held status line when the conversation is lost", async () => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    const speakStatus = vi.fn();
    f.request.onAudio(Buffer.from("current reply"));
    relaySessions.get(f.target.relaySessionId)?.outputOwnership.speak(speakStatus);
    f.request.onEvent?.({ direction: "client", type: "session.continuity.reset" });
    f.request.onReady?.();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(speakStatus).not.toHaveBeenCalled();
  });

  it("keeps an interrupted answer delivered for a provider that announces responses", async () => {
    const f = await createConsultFixture({});
    const session = relaySessions.get(f.target.relaySessionId)!;
    session.outputOwnership.orderSpeech();
    const answer = await f.ask("call-1");
    f.request.onEvent?.({ direction: "server", type: "response.created", responseId: "reply-1" });
    f.request.onAudio(Buffer.from("current reply"));
    await answer("Platform four");
    const handles = session.harness.forcedConsults.handles().length;
    const cancelled = cancelTalkRealtimeRelayTurn({
      ...f.target,
      turnId: f.turn()!,
      reason: "barge-in",
    });
    f.request.onResponseDone?.({ status: "cancelled", responseId: "reply-1" });
    await cancelled;
    expect(handles).toBe(1);
    expect(session.harness.forcedConsults.handles()).toHaveLength(1);
  });

  it.each([
    { label: "one reply each", replies: 2, waitMs: 0 },
    { label: "one reply for both", replies: 1, waitMs: 8_000 },
  ])("waits for two tool results that get $label", async ({ replies, waitMs }) => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    const answer = await f.ask("call-1");
    f.request.onAudio(Buffer.from("current reply"));
    f.request.onToolCall?.({
      itemId: "call-2",
      callId: "call-2",
      name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
      args: { question: "Who collects the children?" },
    });
    const native = f.payloads("toolCall").filter((payload) => payload.forced !== true);
    expect(native).toHaveLength(2);
    for (const { callId } of native) {
      await submitTalkRealtimeRelayToolResult({
        ...f.target,
        callId: String(callId),
        result: { result: `Result of ${String(callId)}` },
      });
    }
    await answer("Platform four");
    f.request.onResponseDone?.({ status: "completed" });
    for (let reply = 0; reply < replies; reply += 1) {
      await vi.advanceTimersByTimeAsync(0);
      expect(f.sent()).toEqual([]);
      f.request.onAudio(Buffer.from("reply"));
      f.request.onResponseDone?.({ status: "completed" });
    }
    if (waitMs) {
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      expect(f.sent()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent()).toEqual([expect.stringContaining("Platform four")]);
  });

  it.each([
    { cause: "Gemini notices an interruption" },
    { cause: "a cancel is confirmed in time", confirmMs: 0 },
    { cause: "a cancel is confirmed late", confirmMs: 1_500 },
  ])("waits for the person and a tool result when $cause", async ({ confirmMs }) => {
    const f = await createConsultFixture({ announcesResponseStart: false });
    const answer = await f.ask("call-1");
    const native = f.payloads("toolCall").findLast((payload) => payload.forced !== true);
    f.request.onAudio(Buffer.from("current reply"));
    await submitTalkRealtimeRelayToolResult({
      ...f.target,
      callId: String(native?.callId),
      result: { result: "Aunt May collects the children" },
    });
    await answer("Platform four");
    let cancelled: Promise<unknown> | undefined;
    if (confirmMs === undefined) {
      f.request.onClearAudio("barge-in");
    } else {
      cancelled = cancelTalkRealtimeRelayTurn({
        ...f.target,
        turnId: f.turn()!,
        reason: "barge-in",
      });
      await vi.advanceTimersByTimeAsync(confirmMs);
    }
    f.request.onResponseDone?.({ status: "cancelled" });
    await cancelled;
    await sendTalkRealtimeRelayAudio({ ...f.target, audioBase64: "AQI=" });
    for (let reply = 0; reply < 2; reply += 1) {
      await vi.advanceTimersByTimeAsync(0);
      expect(f.sent()).toEqual([]);
      f.request.onAudio(Buffer.from("reply"));
      f.request.onResponseDone?.({ status: "completed" });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(f.sent()).toEqual([expect.stringContaining("Platform four")]);
  });
});
