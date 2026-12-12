import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { JSDOM } from "jsdom";
import { expect, onTestFinished, test, vi } from "vitest";
import type { WebSocket } from "ws";
import type { EventFrame } from "../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { GatewayChatEvents } from "../../ui/src/api/gateway-chat-events.ts";
import type { SessionsListResult } from "../../ui/src/api/types.ts";
import type { dispatchInboundMessage } from "../auto-reply/dispatch.js";
import {
  persistSessionTranscriptTurn,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { registerAgentRunContext, sweepStaleRunContexts } from "../infra/agent-run-registry.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import {
  captureGatewayRootWorkReleaseObserver,
  getActiveGatewayRootWorkCount,
} from "../process/gateway-work-admission.js";
import { createNestedToolActivity } from "../sessions/nested-tool-activity.js";
import { flushPendingSessionsChangedEvents } from "./server-methods/session-change-event.js";
import { captureGatewayKernel } from "./server.capture-kernel.test-support.js";
import { startGatewayServerHarness, type GatewayServerHarness } from "./server.e2e-ws-harness.js";
import { broadcastSessionActivitySummary } from "./session-activity-summary-events.js";
import { drainSessionEventPublications } from "./session-event-prepared-row.js";
import { observeSessionEventRowRetention } from "./session-event-row-retention.test-support.js";
import { startSessionRowDeltaSubagents } from "./session-row-delta-run.test-support.js";
import {
  closeSessionRowSocket,
  collectSessionRowFrames,
  resolveLegacyAncestorRefs,
  withoutAncestorRevisions,
} from "./session-row-delta-sockets.test-support.js";
import { getSessionRowProjection } from "./session-row-projection-access.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "./session-utils-store.js";
import {
  dispatchInboundMessageMock,
  installGatewayTestHooks,
  onceMessage,
  rpcReq,
} from "./test-helpers.js";

let harness: GatewayServerHarness;
let kernel: Awaited<ReturnType<(typeof import("./server-kernel.js"))["createGatewayKernel"]>>;
installGatewayTestHooks({
  scope: "suite",
  setup: async () => {
    kernel = await captureGatewayKernel(async () => {
      harness = await startGatewayServerHarness();
    });
  },
  cleanup: async () => harness?.close(),
});

function decodeFrame(decoder: GatewayChatEvents, frame: EventFrame): EventFrame {
  let decoded: EventFrame | undefined;
  decoder.dispatch(frame, (event) => {
    decoded = event;
  });
  return expectDefined(decoded, "decoded frame");
}

function expectSessionRowFrame(
  frame: EventFrame | undefined,
  legacy: EventFrame | undefined,
  decoder: GatewayChatEvents,
  kind: "full" | "base",
): void {
  const encoded = expectDefined(frame, "encoded frame");
  expect(encoded.payload).toHaveProperty(`session.${kind}`);
  expect(withoutAncestorRevisions(decodeFrame(decoder, encoded).payload)).toEqual(
    expectDefined(legacy, "legacy frame").payload,
  );
}

async function request(ws: WebSocket, method: string, params: unknown = {}) {
  const response = await rpcReq(ws, method, params);
  expect(response.ok).toBe(true);
  return response.payload;
}

async function sessionTarget(sessionKey: string) {
  const loaded = await loadGatewaySessionEntryReadOnlyAsync(sessionKey, { agentId: "main" });
  return {
    agentId: "main",
    sessionKey,
    storePath: loaded.storePath,
    sessionId: expectDefined(loaded.entry, "durable session").sessionId,
  };
}

const textContent = (text: string) => [{ type: "text", text }];
const transcriptEvent = (
  eventId: string,
  role: string,
  content: unknown[],
  fields: Record<string, unknown> = {},
) => ({
  eventId,
  message: { role, content, timestamp: Date.now(), ...fields },
});

function installRosterDom() {
  // Retain Node's typed-array realm for SQLite RPC while UI owners register their elements.
  const dom = new JSDOM("<body></body>", { url: "http://localhost", pretendToBeVisual: true });
  for (const name of [
    "window",
    "document",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLButtonElement",
    "HTMLSelectElement",
    "HTMLDialogElement",
    "customElements",
    "Element",
    "Node",
    "Text",
    "Document",
    "DocumentFragment",
    "MutationObserver",
    "Event",
    "CustomEvent",
    "EventTarget",
    "navigator",
    "localStorage",
  ] as const) {
    vi.stubGlobal(name, name === "window" ? dom.window : dom.window[name]);
  }
  return () => {
    vi.unstubAllGlobals();
    dom.window.close();
  };
}

test.each([
  { path: "orphan sweep", count: 1 },
  { path: "terminal row read failure", count: 12 },
])(
  "the sidebar refreshes once after $path",
  async ({ path, count }) => {
    const caps = ["roster-message-bodies-optional", "session-row-deltas"];
    const { ws } = await harness.openClient({ caps });
    const projection = expectDefined(getSessionRowProjection(kernel.gatewayRequestContext), "rows");
    const orphaned = path === "orphan sweep";
    const runs: { sessionKey: string; runId: string }[] = [];
    for (let index = 0; index < count; index++) {
      const sessionKey = `agent:main:quiet-${orphaned ? "orphan" : "terminal"}-${index}`;
      const runId = `${sessionKey}-run`;
      await request(ws, "sessions.create", { key: sessionKey, agentId: "main" });
      const { sessionId } = await sessionTarget(sessionKey);
      registerAgentRunContext(runId, {
        sessionKey,
        agentId: "main",
        sessionId,
        projectSessionActive: true,
        ...(orphaned ? { lastActiveAt: Date.now() - 31 * 60_000 } : {}),
      });
      if (!orphaned) {
        emitAgentEvent({
          runId,
          sessionKey,
          agentId: "main",
          stream: "lifecycle",
          data: { phase: "start", startedAt: Date.now() },
        });
        await vi.waitFor(async () => {
          const { entry } = await loadGatewaySessionEntryReadOnlyAsync(sessionKey, {
            agentId: "main",
          });
          expect(entry?.lifecycleRunId).toBe(runId);
        });
      }
      runs.push({ sessionKey, runId });
    }
    await flushPendingSessionsChangedEvents(kernel.gatewayRequestContext);
    await drainSessionEventPublications(projection);
    const disposeDom = installRosterDom();
    onTestFinished(async () => {
      disposeDom();
      await closeSessionRowSocket(ws);
    });
    const { createGatewayHarness, createTestSessionCapability } =
      await import("../../ui/src/lib/sessions/session-capability.test-support.ts");
    const { createTestGatewayClient } = await import("../../ui/src/test-helpers/gateway-client.ts");
    let listReads = 0;
    const client = createTestGatewayClient((method, params) => {
      if (method === "sessions.list") {
        listReads++;
      }
      return request(ws, method, params);
    });
    const gateway = createGatewayHarness(client);
    const sessions = createTestSessionCapability(gateway.gateway);
    const decoder = new GatewayChatEvents(() => {
      throw new Error("Unexpected row decoder recovery");
    });
    const received = collectSessionRowFrames(ws);
    ws.on("message", (data) => {
      const frame: EventFrame = JSON.parse(data.toString());
      if (frame.event === "sessions.changed" || frame.event === "session.message") {
        decoder.dispatch(frame, gateway.emitEvent);
      }
    });
    await request(ws, "sessions.subscribe");
    await sessions.refresh({ agentId: "main", rowMode: "sidebar" });
    const sidebarRow = (key: string) =>
      sessions.state.result?.sessions.find((row) => row.key === key);
    for (const { sessionKey } of runs) {
      expect(sidebarRow(sessionKey)?.hasActiveRun).toBe(true);
    }
    const before = listReads;
    if (orphaned) {
      expect(sweepStaleRunContexts()).toBeGreaterThan(0);
    } else {
      using prepare = vi.spyOn(projection, "withPreparedExactRows");
      for (const [index] of runs.entries()) {
        prepare.mockRejectedValueOnce(
          index % 2 === 0
            ? new WorkerTaskError("Session row preparation capacity reached", "overloaded")
            : new Error("Synthetic row read failure"),
        );
      }
      for (const run of runs) {
        emitAgentEvent({
          ...run,
          agentId: "main",
          stream: "lifecycle",
          data: { phase: "end", endedAt: Date.now() },
        });
      }
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(count), { timeout: 3_000 });
    }
    await vi.waitFor(
      () => {
        const invalidations = received.filter(
          ({ payload }) =>
            isRecord(payload) && runs.some(({ sessionKey }) => payload.sessionKey === sessionKey),
        );
        expect(invalidations).toHaveLength(count);
        expect(invalidations.map((frame) => frame.payload)).toEqual(
          expect.arrayContaining(
            runs.map(({ sessionKey }) => ({
              sessionKey,
              agentId: "main",
              reason: "run-settled",
              ts: expect.any(Number),
            })),
          ),
        );
      },
      { timeout: 3_000 },
    );
    await vi.waitFor(
      () => {
        for (const { sessionKey } of runs) {
          const row = expectDefined(sidebarRow(sessionKey), "sidebar row");
          expect(row.hasActiveRun).not.toBe(true);
          expect(row.status).not.toBe("running");
          if (!orphaned) {
            expect(row.status).toBe("done");
          }
        }
      },
      { timeout: 7_000 },
    );
    expect(listReads - before).toBe(1);
  },
  18_000,
);

test("capable and legacy sockets produce identical session payloads and consumer state", async () => {
  const readRetention = observeSessionEventRowRetention();
  const deltaCaps = [
    "session-scoped-events",
    "session-row-deltas",
    "session-event-field-refs",
    "roster-message-bodies-optional",
  ];
  const capable = await harness.openClient({ caps: deltaCaps });
  const legacy = await harness.openClient({ caps: ["session-scoped-events"] });
  const roster = await harness.openClient({ caps: deltaCaps });
  const keys = Array.from({ length: 5 }, (_, depth) => `agent:main:row-delta-depth-${depth}`);
  const key = expectDefined(keys.at(-1), "nested leaf");
  const runId = "row-delta-controlled-turn";
  for (const [depth, childKey] of keys.entries()) {
    await request(capable.ws, "sessions.create", {
      key: childKey,
      agentId: "main",
      visibility: "shared",
      ...(depth > 0 ? { parentSessionKey: keys[depth - 1], spawnDepth: depth } : {}),
    });
  }
  const projection = expectDefined(
    getSessionRowProjection(kernel.gatewayRequestContext),
    "projection",
  );
  const summaryContext = {
    getSessionRowProjection: () => projection,
    broadcast: kernel.gatewayRequestContext.broadcast,
  };
  const publishSummary = (target: Awaited<ReturnType<typeof sessionTarget>>) =>
    broadcastSessionActivitySummary(
      { key: target.sessionKey, agentId: "main", storePath: target.storePath },
      summaryContext,
    );
  const drain = async (sockets = [capable.ws, legacy.ws, roster.ws]) => {
    await flushPendingSessionsChangedEvents(kernel.gatewayRequestContext);
    await drainSessionEventPublications(projection);
    // Replies order each socket's already handed-off event frames before comparison.
    for (const ws of sockets) {
      await request(ws, "sessions.list", { agentId: "main", rowMode: "sidebar" });
    }
  };
  await drain();
  for (const { ws } of [capable, legacy]) {
    await request(ws, "sessions.subscribe");
    await request(ws, "sessions.messages.subscribe", { key });
  }
  await request(roster.ws, "sessions.subscribe");
  // Every exact kind retains bodies, including independently identified observers.
  for (const [depth, childKey] of keys.slice(0, -1).entries()) {
    await request(capable.ws, "sessions.messages.subscribe", {
      key: childKey,
      subscriptionId: `observer-${depth}`,
      ...(depth === 1 ? { mode: "narration" } : {}),
      ...(depth === 2 ? { includeApprovals: true } : {}),
    });
  }
  const initial = await rpcReq<SessionsListResult>(legacy.ws, "sessions.list", {
    agentId: "main",
    rowMode: "sidebar",
  });
  const initialRows = expectDefined(initial.payload, "roster");
  const streams = [collectSessionRowFrames(capable.ws), collectSessionRowFrames(legacy.ws)];
  const rosterFrames = collectSessionRowFrames(roster.ws);
  let fullBodiesFrom = Number.POSITIVE_INFINITY;
  let finishSubagents = () => {};
  onTestFinished(() => finishSubagents());
  const completed = createDeferred();
  let dispatchFailure: unknown;
  const rootReleased = createDeferred<"settled" | "reset">();
  dispatchInboundMessageMock.mockImplementationOnce(async (args: unknown) => {
    const { dispatcher, replyOptions } = args as Parameters<typeof dispatchInboundMessage>[0];
    try {
      const observeRelease = expectDefined(
        captureGatewayRootWorkReleaseObserver(),
        "root admission",
      );
      observeRelease(rootReleased.resolve);
      const userReceived = onceMessage(legacy.ws, (frame) => {
        const message = frame.payload?.message;
        return (
          frame.event === "session.message" &&
          frame.payload?.sessionKey === key &&
          isRecord(message) &&
          message.role === "user"
        );
      });
      await Promise.all([
        replyOptions?.userTurnTranscriptRecorder?.persistApproved(),
        userReceived,
      ]);
      await replyOptions?.onAgentRunStart?.(runId);
      finishSubagents = await startSessionRowDeltaSubagents(keys);
      emitAgentEvent({
        runId,
        sessionKey: key,
        agentId: "main",
        stream: "lifecycle",
        data: { phase: "start", startedAt: Date.now() },
      });
      for (const [depth, childKey] of keys.entries()) {
        if (depth === 2) {
          await drain();
          expect(rosterFrames.filter((frame) => frame.event === "session.message")).toHaveLength(
            13,
          );
          await request(roster.ws, "sessions.subscribe", { includeMessageBodies: true });
          fullBodiesFrom = rosterFrames.length;
          // A regular roster subscription must not reset the plugin preference.
          await request(roster.ws, "sessions.subscribe");
        }
        const target = await sessionTarget(childKey);
        for (let index = 0; index < 2; index++) {
          const callId = `${depth}-${index}`;
          const messages = [
            transcriptEvent(`${callId}:call`, "assistant", [
              {
                type: "toolCall",
                id: callId,
                name: "exec",
                arguments: { command: "rg rowDelta src/gateway" },
              },
            ]),
            transcriptEvent(
              `${callId}:result`,
              "toolResult",
              textContent("Synthetic tool output.\n".repeat(300)),
              {
                toolCallId: callId,
                toolName: "exec",
              },
            ),
            {
              eventId: `${callId}:nested`,
              message: createNestedToolActivity({
                runId,
                scopeId: `scope-${depth}`,
                afterEntryId: null,
                startOrder: index,
                parentToolCallId: callId,
                toolCallId: `${callId}-nested`,
                toolName: "read",
                input: { path: "src/gateway/server-session-events.ts" },
                result: { content: textContent("Synthetic nested output.\n".repeat(300)) },
                isError: false,
                startedAt: Date.now(),
                timestamp: Date.now(),
              }),
            },
          ];
          // This tests individual message bodies; bursts intentionally coalesce into a reset.
          for (const message of messages) {
            let received: Promise<unknown> | undefined;
            await persistSessionTranscriptTurn(target, {
              touchSessionEntry: true,
              runId,
              messages: [message],
              onMessageCommitted: ({ messageId }) => {
                received = onceMessage(
                  roster.ws,
                  (frame) =>
                    frame.event === "session.message" && frame.payload?.messageId === messageId,
                );
                void received.catch(() => undefined);
              },
            });
            if (!received) {
              throw new Error("Expected a committed tool message receipt");
            }
            await received;
          }
        }
        const fresh = await loadGatewaySessionEntryReadOnlyAsync(childKey, { agentId: "main" });
        const entry = expectDefined(fresh.entry, "current child");
        replaceSessionEntrySync(
          { agentId: "main", sessionKey: childKey, storePath: fresh.storePath },
          {
            ...entry,
            activitySummary: {
              version: 1,
              formatRevision: 3,
              text: "Verified the nested tool run and transport receipts.",
              updatedAt: Date.now(),
              sessionId: entry.sessionId,
              lifecycleRevision: entry.lifecycleRevision,
              generation: null,
              maxSeq: null,
              leafEntryId: null,
              coveredMessages: 0,
              totalMessages: 0,
              omittedContent: false,
            },
          },
        );
        for (let repeat = 0; repeat < 2; repeat++) {
          await publishSummary({ ...target, storePath: fresh.storePath });
        }
      }
      const leaf = await sessionTarget(key);
      await persistSessionTranscriptTurn(leaf, {
        touchSessionEntry: true,
        runId,
        messages: [
          transcriptEvent(`${runId}:reply`, "assistant", textContent("Synthetic final reply."), {
            stopReason: "stop",
          }),
        ],
      });
      const queuedFinal = dispatcher.sendFinalReply({ text: "Synthetic final reply." });
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
      emitAgentEvent({
        runId,
        sessionKey: key,
        agentId: "main",
        stream: "lifecycle",
        data: { phase: "end", endedAt: Date.now() },
      });
      return { queuedFinal, counts: dispatcher.getQueuedCounts() };
    } catch (error) {
      dispatchFailure = error;
      throw error;
    } finally {
      completed.resolve();
    }
  });
  // Both recipient projections must observe the same producer clock, as one publication does.
  const producerClock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  await request(capable.ws, "chat.send", {
    sessionKey: key,
    message: "Synthetic controlled nested tool run.",
    idempotencyKey: runId,
  });
  await completed.promise;
  if (dispatchFailure !== undefined) {
    throw new Error("Session row proof dispatch failed", { cause: dispatchFailure });
  }
  expect(await rootReleased.promise).toBe("settled");
  expect(getActiveGatewayRootWorkCount()).toBe(0);
  await drain();
  producerClock.mockRestore();
  const encoded = expectDefined(streams[0], "encoded stream");
  const baseline = expectDefined(streams[1], "legacy stream");
  expect(encoded.length).toBeGreaterThan(20);
  expect(encoded).toHaveLength(baseline.length);
  const reconnect = vi.fn();
  const decoder = new GatewayChatEvents(reconnect);
  const rosterDecoder = new GatewayChatEvents(reconnect);
  let omittedRosterMessages = 0;
  let completeRosterMessages = 0;
  expect(rosterFrames).toHaveLength(baseline.length);
  const disposeDom = installRosterDom();
  let disposeConsumers = () => {};
  onTestFinished(() => {
    disposeConsumers();
    disposeDom();
  });
  const { createSessionRowDeltaConsumers } =
    await import("../../ui/src/test-helpers/session-row-delta-consumers.ts");
  // Receipt sampling belongs to each UI owner; both streams observe the same client clock.
  const clientClock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  const consumers = await Promise.all(
    [0, 1].map(() => createSessionRowDeltaConsumers(structuredClone(initialRows), key)),
  );
  onTestFinished(() => {
    clientClock.mockRestore();
  });
  disposeConsumers = () => consumers.forEach((consumer) => consumer.dispose());
  let patches = 0;
  const resolvedBaseline = resolveLegacyAncestorRefs(baseline);
  for (const [index, frame] of encoded.entries()) {
    const original = expectDefined(baseline[index], "corresponding legacy frame");
    patches += JSON.stringify(frame.payload).includes('"base":') ? 1 : 0;
    const decoded = decodeFrame(decoder, frame);
    expect(withoutAncestorRevisions(decoded.payload), `frame ${index} ${frame.event}`).toEqual(
      resolvedBaseline[index]?.payload,
    );
    const rosterFrame = expectDefined(rosterFrames[index], "corresponding roster frame");
    const rosterDecoded = decodeFrame(rosterDecoder, rosterFrame);
    const expectedPayload = { ...(decoded.payload as Record<string, unknown>) };
    if (frame.event === "session.message") {
      expect(original.payload).toHaveProperty("message");
      expect(decoded.payload).toHaveProperty("message");
      if (index < fullBodiesFrom) {
        delete expectedPayload.message;
        expect(rosterFrame.payload).not.toHaveProperty("message");
        omittedRosterMessages++;
      } else {
        completeRosterMessages += 1;
      }
      if (omittedRosterMessages === 1) {
        // Decoding preserves the full envelope, independent of object property order.
        expect({
          ...decoded,
          seq: original.seq,
          payload: withoutAncestorRevisions(decoded.payload),
        }).toEqual(resolvedBaseline[index]);
      }
    }
    expect(
      withoutAncestorRevisions(rosterDecoded?.payload),
      `roster frame ${index} ${frame.event}`,
    ).toEqual(withoutAncestorRevisions(expectedPayload));
    consumers[0]?.apply(decoded);
    consumers[1]?.apply(original);
    expect(consumers[0]?.snapshot(), `consumer state after frame ${index}`).toEqual(
      consumers[1]?.snapshot(),
    );
  }
  expect(omittedRosterMessages).toBeGreaterThan(0);
  expect(completeRosterMessages).toBeGreaterThan(0);
  expect(patches).toBeGreaterThan(10);
  expect(reconnect).not.toHaveBeenCalled();
  expect(consumers[0]?.snapshot().chat.messages.length).toBeGreaterThan(0);
  expect(baseline).toContainEqual(
    expect.objectContaining({ payload: expect.objectContaining({ reason: "activity-summary" }) }),
  );
  expect(baseline).toContainEqual(
    expect.objectContaining({
      event: "session.message",
      payload: expect.objectContaining({ message: expect.objectContaining({ role: "custom" }) }),
    }),
  );
  expect(
    baseline.some(
      (frame) =>
        frame.event === "sessions.changed" &&
        (!isRecord(frame.payload) || frame.payload.reason !== "activity-summary"),
    ),
  ).toBe(true);
  expect((await readRetention()).entries).toBeGreaterThan(0);
  const summaryTarget = await sessionTarget(key);
  const publishRecap = () => publishSummary(summaryTarget);
  await publishRecap();
  await drain();
  expectSessionRowFrame(
    encoded.at(-1),
    resolveLegacyAncestorRefs(baseline).at(-1),
    decoder,
    "base",
  );
  await closeSessionRowSocket(roster.ws);
  await closeSessionRowSocket(capable.ws);
  const reopened = await harness.openClient({
    caps: ["session-scoped-events", "session-row-deltas"],
  });
  const reopenedFrames = collectSessionRowFrames(reopened.ws);
  await request(reopened.ws, "sessions.subscribe");
  const reopenedDecoder = new GatewayChatEvents(reconnect);
  await publishRecap();
  await drain([reopened.ws, legacy.ws]);
  expectSessionRowFrame(
    reopenedFrames.at(-1),
    resolveLegacyAncestorRefs(baseline).at(-1),
    reopenedDecoder,
    "full",
  );
  await publishRecap();
  await drain([reopened.ws, legacy.ws]);
  expectSessionRowFrame(
    reopenedFrames.at(-1),
    resolveLegacyAncestorRefs(baseline).at(-1),
    reopenedDecoder,
    "base",
  );
  expect(reconnect).not.toHaveBeenCalled();
  await Promise.all([closeSessionRowSocket(reopened.ws), closeSessionRowSocket(legacy.ws)]);
  await vi.waitFor(async () =>
    expect(await readRetention()).toEqual({ entries: 0, estimatedBytes: 0 }),
  );
});
