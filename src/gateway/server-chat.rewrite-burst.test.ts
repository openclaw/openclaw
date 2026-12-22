import { expect, it } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { broadcastFor, createBroadcastPeer } from "./server-broadcast.test-support.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";

const sessionKey = "agent:main:burst";
const runId = "burst";
const caps = [
  GATEWAY_CLIENT_CAPS.SESSION_SCOPED_EVENTS,
  GATEWAY_CLIENT_CAPS.CHAT_ONLY_ASSISTANT_TEXT,
];

function setup() {
  const h = createAgentEventTestHarness({ lifecycleErrorRetryGraceMs: 0 });
  h.register(runId, sessionKey, runId);
  const reader = createBroadcastPeer("reader", false, { caps });
  const other = createBroadcastPeer("other", false, { caps });
  const legacy = createBroadcastPeer("legacy", true);
  h.sessionMessageSubscribers.subscribe("reader", sessionKey);
  h.sessionMessageSubscribers.subscribe("other", "agent:main:other");
  h.sessionEventSubscribers.subscribe("reader");
  const api = broadcastFor([reader, other, legacy], {
    sessionMessageSubscribers: h.sessionMessageSubscribers,
  });
  h.broadcast.mockImplementation(api.broadcast);
  h.broadcastToConnIds.mockImplementation(api.broadcastToConnIds);
  let seq = 0;
  const emit = (stream: string, data: Record<string, unknown>) =>
    h.handler({ runId, stream, data, seq: ++seq, ts: Date.now() });
  const rewrite = (text: string) => emit("assistant", { text, replace: true });
  return { h, reader, other, legacy, api, emit, rewrite };
}

it("sends the first visible text even while another write is in flight", async () => {
  const { reader, api, rewrite } = setup();
  api.broadcast("tick", {});
  await rewrite("First");
  expect(reader.frames.at(-1)).toMatchObject({ seq: 2, payload: { deltaText: "First" } });
  await rewrite("Corrected");
  expect(reader.frames).toMatchObject([
    { event: "tick", seq: 1 },
    { event: "chat", seq: 2, payload: { deltaText: "First" } },
  ]);
  reader.complete();
  reader.complete();
  expect(reader.frames.at(-1)).toMatchObject({
    seq: 3,
    payload: { replace: true, deltaText: "Corrected" },
  });
});

it.each(["end", "error"])(
  "collapses superseded chat rewrites before tool and %s barriers",
  async (phase) => {
    const { h, reader, other, legacy, emit, rewrite } = setup();
    await rewrite("First");
    expect(reader.frames).toMatchObject([{ seq: 1, payload: { deltaText: "First" } }]);
    const drafts = Array.from({ length: 32 }, (_, index) => `Draft ${index}`);
    for (const draft of drafts) {
      await rewrite(draft);
    }
    await emit("assistant", { text: "Draft 31!", delta: "!" });
    h.chatRunState.flushPendingText(runId);
    const tool = { phase: "result", toolCallId: "lookup", name: "read", result: { value: 42 } };
    await emit("tool", tool);
    expect(reader.frames).toMatchObject([
      { event: "chat", seq: 1, payload: { deltaText: "First" } },
      {
        event: "chat",
        seq: 2,
        payload: {
          seq: 34,
          deltaText: "Draft 31!",
          replace: true,
          message: { content: [{ text: "Draft 31!" }] },
        },
      },
      { event: "session.tool", seq: 3, payload: { data: tool } },
    ]);
    expect(
      legacy.frames.filter(({ event }) => event === "chat").map(({ payload }) => payload),
    ).toMatchObject(["First", ...drafts, "!"].map((deltaText) => ({ deltaText })));
    await emit("assistant", { text: "Draft 31! obsolete", delta: " obsolete" });
    h.chatRunState.flushPendingText(runId);
    await rewrite("Corrected");
    await h.emit(
      runId,
      "lifecycle",
      { phase, ...(phase === "error" ? { error: "failed" } : {}) },
      { seq: 38 },
    );
    while (reader.callbacks.length) {
      reader.complete();
    }
    expect(reader.frames.slice(3)).toMatchObject([
      { event: "chat", seq: 4, payload: { replace: true, deltaText: "Corrected" } },
      { event: "agent", seq: 5, payload: { stream: "lifecycle", data: { phase } } },
      {
        event: "chat",
        seq: 6,
        payload:
          phase === "error"
            ? { state: "error", errorMessage: "failed" }
            : { state: "final", message: { content: [{ text: "Corrected" }] } },
      },
      { event: "sessions.changed", seq: 7, payload: { phase, runId, sessionKey } },
    ]);
    expect(other.frames).toEqual([]);
    expect(legacy.frames.map(({ seq }) => seq)).toEqual(legacy.frames.map((_, index) => index + 1));
  },
);
