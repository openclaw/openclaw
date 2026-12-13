import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect } from "vitest";
import type { RawData, WebSocket } from "ws";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { claimAgentRunContext, clearAgentRunContext } from "../infra/agent-run-registry.js";
import { waitForSessionEvent } from "./session-message-event.test-support.js";
import { connectOk, prepareGatewayReplyRuntimeForTest, rpcReq } from "./test-helpers.server.js";

export async function expectSessionStreamFanout({
  a,
  b,
  scoped,
  streamScoped,
  legacy,
  subscribeMessages,
  timeoutMs,
}: {
  a: string;
  b: string;
  scoped: WebSocket;
  streamScoped: WebSocket;
  legacy: WebSocket;
  subscribeMessages: (ws: WebSocket, key: string) => Promise<void>;
  timeoutMs: number;
}) {
  const collect = (ws: WebSocket) => {
    const seq: number[] = [];
    const runs = new Map<string, [string, unknown][]>();
    ws.on("message", (data: RawData) => {
      const frame = JSON.parse(rawDataToString(data));
      if (frame.type !== "event") {
        return;
      }
      if (typeof frame.seq === "number") {
        seq.push(frame.seq);
      }
      const payload = asOptionalRecord(frame.payload);
      if (
        (frame.event === "agent" || frame.event === "chat" || frame.event === "session.tool") &&
        typeof payload?.runId === "string"
      ) {
        const events = runs.get(payload.runId) ?? [];
        events.push([frame.event, frame.event === "chat" ? payload.state : payload.stream]);
        runs.set(payload.runId, events);
      }
    });
    return { seq, runs };
  };
  const selected = collect(scoped);
  const stream = collect(streamScoped);
  const all = collect(legacy);
  const scopes = ["operator.read", "operator.write"];
  await connectOk(legacy, { scopes });
  await connectOk(scoped, { scopes, caps: [GATEWAY_CLIENT_CAPS.SESSION_SCOPED_EVENTS] });
  const streamCap = "session-scoped-stream-deltas";
  const streamHello = await connectOk(streamScoped, { scopes, caps: [streamCap] });
  const list = (ws: WebSocket) => rpcReq(ws, "sessions.list", { agentId: "main" }, timeoutMs);
  for (const ws of [legacy, scoped, streamScoped]) {
    expect((await list(ws)).ok).toBe(true);
    expect((await rpcReq(ws, "sessions.subscribe")).ok).toBe(true);
  }

  // A chat.send ACK belongs to its caller. The full opt-in does not deliver even its own chat.final.
  await prepareGatewayReplyRuntimeForTest();
  const ownRun = "fanout-list-only-send";
  const [send] = await Promise.all([
    rpcReq(
      scoped,
      "chat.send",
      { sessionKey: b, message: "/status", idempotencyKey: ownRun },
      45_000,
    ),
    ...[legacy, streamScoped].map((ws) =>
      waitForSessionEvent(ws, "chat", { sessionKey: b, runId: ownRun, state: "final" }, 75_000),
    ),
  ]);
  expect(send.ok, JSON.stringify(send)).toBe(true);
  // An RPC response on the same socket follows any already-queued delivery; no timeout-based absence checks.
  expect((await list(scoped)).ok).toBe(true);
  expect(selected.runs.has(ownRun)).toBe(false);

  const publish = async (key: string, runId: string, visible: boolean) => {
    const final = Promise.all(
      (visible ? [legacy, scoped, streamScoped] : [legacy, streamScoped]).map((ws) =>
        waitForSessionEvent(ws, "chat", { sessionKey: key, runId, state: "final" }, timeoutMs),
      ),
    );
    try {
      claimAgentRunContext(runId, { sessionKey: key, agentId: "main" });
      emitAgentEvent({ runId, stream: "assistant", data: { text: "Hello", delta: "Hello" } });
      emitAgentEvent({
        runId,
        stream: "tool",
        data: { phase: "start", name: "read", toolCallId: `${runId}-tool` },
      });
      emitAgentEvent({
        runId,
        stream: "lifecycle",
        data: { phase: "end", startedAt: 1, endedAt: 2 },
      });
      await final;
      if (!visible) {
        expect((await list(scoped)).ok).toBe(true);
      }
      const expected = [
        ["agent", "assistant"],
        ["chat", "delta"],
        ["session.tool", "tool"],
        ["agent", "lifecycle"],
        ["chat", "final"],
      ];
      expect(all.runs.get(runId)).toEqual(expected);
      expect(selected.runs.get(runId)).toEqual(visible ? expected : undefined);
      expect(stream.runs.get(runId)).toEqual(
        visible
          ? expected
          : [
              ["session.tool", "tool"],
              ["chat", "final"],
            ],
      );
    } finally {
      clearAgentRunContext(runId);
    }
  };
  // Sidebar-only state is not a stream subscription, even when it lists the emitted session.
  await publish(a, "fanout-list-only", false);
  for (const ws of [scoped, streamScoped]) {
    await subscribeMessages(ws, a);
  }
  await publish(b, "fanout-other-b", false);
  await publish(a, "fanout-selected-a", true);
  for (const ws of [scoped, streamScoped]) {
    expect((await rpcReq(ws, "sessions.messages.unsubscribe", { key: a })).ok).toBe(true);
    await subscribeMessages(ws, b);
  }
  await publish(a, "fanout-retired-a", false);
  await publish(b, "fanout-selected-b", true);
  expect(streamHello).toMatchObject({
    features: { capabilities: expect.arrayContaining([streamCap]) },
  });
  for (const { seq } of [selected, stream, all]) {
    expect(seq.length).toBeGreaterThan(0);
    expect(seq).toEqual(seq.map((_, i) => i + 1));
  }
}
