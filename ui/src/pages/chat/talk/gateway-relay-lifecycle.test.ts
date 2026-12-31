// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  createClient,
  createTransport,
  startTransport,
  emitTalkEvent,
  requestCallsFor,
  listeners,
  processors,
  getUserMedia,
  installGatewayRelayTestFixture,
} from "./gateway-relay.test-support.ts";
import { audioFixture } from "./input.test-support.ts";
import type { RealtimeTalkEvent } from "./shared.ts";

function lifecycle(sessionId: string, type: "session.ready" | "session.closed") {
  return {
    id: `${sessionId}:1`,
    type,
    sessionId,
    seq: 1,
    timestamp: "2026-05-05T00:00:00.000Z",
    mode: "realtime",
    transport: "gateway-relay",
    brain: "agent-consult",
    payload: {},
  } satisfies RealtimeTalkEvent;
}

describe("Gateway relay lifecycle callbacks", () => {
  installGatewayRelayTestFixture();

  it.each([false, true])(
    "completes a remotely ended relay with lifecycle metadata: %s",
    async (withLifecycle) => {
      const onTalkEvent = vi.fn();
      const client = createClient();
      const transport = await createTransport({ client, callbacks: { onTalkEvent } });
      await startTransport(transport);
      emitTalkEvent({
        relaySessionId: "relay-1",
        type: "close",
        reason: "completed",
        ...(withLifecycle ? { talkEvent: lifecycle("relay-1", "session.closed") } : {}),
      });
      expect(onTalkEvent).toHaveBeenCalledExactlyOnceWith({
        type: "session.closed",
        outcome: "completed",
      });
      await transport.stop();
      expect(requestCallsFor(client, "talk.session.close")).toHaveLength(0);
      expect(listeners.size).toBe(0);
    },
  );

  it.each([
    ["ready", "session.ready"],
    ["close", "session.closed"],
  ] as const)("forwards only this relay's %s lifecycle signal", async (type, lifecycleType) => {
    const onTalkEvent = vi.fn();
    const transport = await createTransport({ callbacks: { onTalkEvent } });

    await startTransport(transport);
    const event = {
      relaySessionId: "relay-other",
      type,
      ...(type === "close" ? { reason: "error" } : {}),
      talkEvent: lifecycle("relay-other", lifecycleType),
    };
    emitTalkEvent(event);

    expect(onTalkEvent).not.toHaveBeenCalled();
    emitTalkEvent({
      ...event,
      relaySessionId: "relay-1",
      talkEvent: lifecycle("relay-1", lifecycleType),
    });
    expect(onTalkEvent).toHaveBeenCalledExactlyOnceWith({ type: lifecycleType });
    void transport.stop();
  });

  it.each(["talk event", "status"] as const)(
    "releases local resources when a close %s callback throws",
    async (callbackKind) => {
      const { stream, track } = audioFixture();
      getUserMedia.mockResolvedValue(stream);
      const throwingCallback = vi.fn();
      const onTalkEvent = callbackKind === "talk event" ? throwingCallback : vi.fn();
      const client = createClient();
      const transport = await createTransport({
        client,
        callbacks: {
          onTalkEvent,
          onStatus: callbackKind === "status" ? throwingCallback : undefined,
        },
      });

      await startTransport(transport);
      throwingCallback.mockImplementation(() => {
        throw new Error("consumer failed");
      });
      expect(() =>
        emitTalkEvent({
          relaySessionId: "relay-1",
          type: "close",
          reason: "error",
          talkEvent:
            callbackKind === "talk event"
              ? { ...lifecycle("relay-1", "session.closed"), final: true }
              : undefined,
        }),
      ).toThrow("consumer failed");

      expect(onTalkEvent).toHaveBeenCalledExactlyOnceWith({ type: "session.closed" });
      expect(track.stop).toHaveBeenCalledOnce();
      expect(processors.at(-1)?.disconnect).toHaveBeenCalledOnce();
      expect(listeners.size).toBe(0);
      emitTalkEvent({ relaySessionId: "relay-1", type: "ready" });
      void transport.stop();
      expect(requestCallsFor(client, "talk.session.close")).toHaveLength(0);
    },
  );
});
