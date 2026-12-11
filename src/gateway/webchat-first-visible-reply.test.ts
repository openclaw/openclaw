import { performance } from "node:perf_hooks";
import { expect, it, onTestFinished, vi } from "vitest";
import { onDiagnosticEvent, waitForDiagnosticEventsDrained } from "../infra/diagnostic-events.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import { makeClient } from "./server-broadcast.test-helpers.js";
import { createChatRunState } from "./server-chat-state.js";
import { broadcastChatDelta, broadcastChatFinal } from "./server-methods/chat-broadcast.js";
import { GatewayClientRegistry } from "./server/client-registry.js";
import { prepareWebchatFirstVisibleReply } from "./webchat-first-visible-reply.js";

function webchatClient() {
  const peer = makeClient("sender", "operator", ["operator.read"]);
  peer.client.connect.client = {
    id: "webchat-ui",
    mode: "webchat",
    version: "test",
    platform: "web",
  };
  return peer;
}

it.each(["delta", "final"] as const)(
  "times the first delivered %s on the monotonic clock despite a two-hour wall-clock step",
  async (first) => {
    const peer = webchatClient();
    const other = makeClient("other", "operator", ["operator.read"]);
    const samples: number[] = [];
    onTestFinished(
      onDiagnosticEvent((event) => {
        if (event.type === "message.first_visible_reply" && event.channel === "webchat") {
          samples.push(event.durationMs);
        }
      }),
    );
    using monotonic = vi.spyOn(performance, "now");
    using wall = vi.spyOn(Date, "now");
    const received = 123;
    monotonic.mockReturnValue(received);
    wall.mockReturnValue(performance.timeOrigin + received);
    const request = { chatSendReceivedAtMs: performance.now() };
    const onChatFrameSent = prepareWebchatFirstVisibleReply({
      client: peer.client,
      request,
      systemGenerated: false,
    });
    const chatRunState = createChatRunState();
    const runId = "run";
    const sessionKey = "agent:main:test";
    chatRunState.registry.add(runId, { clientRunId: runId, sessionKey, onChatFrameSent });
    const broadcast = createGatewayBroadcaster({
      clients: new GatewayClientRegistry([other.client, peer.client]),
    });
    const context = {
      ...broadcast,
      chatRunState,
      agentRunSeq: new Map<string, number>(),
      nodeSendToSession: vi.fn(),
    };
    const params = { context, sessionKey, runId, terminalEntry: undefined };
    const text = (value: string) => ({
      role: "assistant",
      content: [{ type: "text", text: value }],
    });
    let deliver: (() => void) | undefined;
    peer.socket.send.mockImplementation((_frame, _options, callback: () => void) => {
      deliver = callback;
    });
    other.socket.send.mockImplementation((_frame, _options, callback: () => void) => callback());
    monotonic.mockReturnValue(received + 25);
    wall.mockReturnValue(performance.timeOrigin + received + 25 + 2 * 60 * 60 * 1_000);
    for (const message of [undefined, text("  "), text("NO_REPLY")]) {
      broadcastChatFinal({ ...params, message });
      deliver?.();
    }
    await waitForDiagnosticEventsDrained();
    expect(samples).toEqual([]);
    if (first === "delta") {
      broadcastChatDelta({ ...params, text: "hello", isCurrent: () => true });
    } else {
      broadcastChatFinal({ ...params, message: text("hello") });
    }
    await waitForDiagnosticEventsDrained();
    expect(samples).toEqual([]);
    deliver?.();
    broadcastChatFinal({ ...params, message: text("done") });
    deliver?.();
    await waitForDiagnosticEventsDrained();
    expect(samples).toEqual([25]);
  },
);

it("does not arm a timer for synthetic or system inputs", () => {
  const { client } = webchatClient();
  const params = { client, request: { chatSendReceivedAtMs: 1 }, systemGenerated: false };
  expect(prepareWebchatFirstVisibleReply({ ...params, systemGenerated: true })).toBeUndefined();
  expect(
    prepareWebchatFirstVisibleReply({
      ...params,
      client: { ...client, internal: { syntheticClient: true } },
    }),
  ).toBeUndefined();
});
