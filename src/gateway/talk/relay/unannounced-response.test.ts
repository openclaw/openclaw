import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RealtimeVoiceBridgeCreateRequest } from "../../../talk/provider-contexts.js";
import type { RealtimeVoiceBridge } from "../../../talk/provider-types.js";
import { useRelayFixtures } from "./fixture.test-support.js";
import { createIdleRelayProvider, makeRelayTransport } from "./index.test-support.js";
import {
  cancelTalkRealtimeRelayTurn,
  sendTalkRealtimeRelayAudio,
  submitTalkRealtimeRelayToolResult,
} from "./operations.js";
import { relaySessions } from "./state.js";

const OWNERLESS = "Realtime provider output has no live response owner.";

describe("talk realtime relay responses without response.created", () => {
  const createRelay = useRelayFixtures();
  beforeEach(() => vi.useFakeTimers());

  async function createFixture(overrides: Partial<RealtimeVoiceBridge> = {}) {
    let captured: RealtimeVoiceBridgeCreateRequest | undefined;
    const broadcastToConnIds = vi.fn<(event: string, payload: Record<string, unknown>) => void>();
    const { relaySessionId } = await createRelay({
      context: { broadcastToConnIds, broadcast: vi.fn(), logGateway: { warn: vi.fn() } } as never,
      provider: createIdleRelayProvider((request) => {
        captured = request;
        return makeRelayTransport(overrides);
      }),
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
      // One completed exchange: participant audio opens the turn, the provider answers and ends it.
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

      // The provider's terminal ends that turn like any other response.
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

    // No microphone frame arrived since the turn ended; the provider speaks on its own.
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
});
