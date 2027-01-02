import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { JSDOM } from "jsdom";
import pLimit from "p-limit";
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
import {
  clearAgentRunContext,
  registerAgentRunContext,
  sweepStaleRunContexts,
} from "../infra/agent-run-registry.js";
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
    onTestFinished(() => closeSessionRowSocket(ws));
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
    onTestFinished(disposeDom);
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
      const frame: EventFrame = JSON.parse(rawDataToString(data));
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
    const exact = await harness.openClient({ caps });
    onTestFinished(() => closeSessionRowSocket(exact.ws));
    const quiet = expectDefined(runs.at(-1), "quiet run");
    await request(exact.ws, "sessions.messages.subscribe", { key: quiet.sessionKey });
    let toolReceipt: Promise<unknown> | undefined;
    const { sessionEntry } = await persistSessionTranscriptTurn(
      await sessionTarget(quiet.sessionKey),
      {
        runId: quiet.runId,
        touchSessionEntry: true,
        messages: [
          transcriptEvent(
            `${quiet.runId}:tool`,
            "toolResult",
            textContent("Synthetic final tool receipt"),
            { toolCallId: "quiet-tool", toolName: "read", isError: false },
          ),
        ],
        onMessageCommitted: ({ messageId }) => {
          toolReceipt = onceMessage(exact.ws, (frame) => frame.payload?.messageId === messageId);
          void toolReceipt.catch(() => undefined);
        },
      },
    );
    await expectDefined(toolReceipt, "exact tool receipt");
    await drainSessionEventPublications(projection);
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
    expect(sidebarRow(quiet.sessionKey)?.updatedAt).toBeGreaterThanOrEqual(
      expectDefined(sessionEntry, "committed tool row").updatedAt,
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
  const mobile = await harness.openClient({
    caps: ["session-scoped-events", "session-event-field-refs"],
  });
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
  const drain = async (sockets = [capable.ws, legacy.ws, mobile.ws, roster.ws]) => {
    await flushPendingSessionsChangedEvents(kernel.gatewayRequestContext);
    await drainSessionEventPublications(projection);
    for (const ws of sockets) {
      await request(ws, "sessions.list", { agentId: "main", rowMode: "sidebar" });
    }
  };
  await drain();
  // Legacy encoding is the baseline here, so it requests the bodies capable exact observers get.
  await request(capable.ws, "sessions.subscribe");
  for (const { ws } of [legacy, mobile]) {
    await request(ws, "sessions.subscribe", { includeMessageBodies: true });
  }
  for (const { ws } of [capable, legacy, mobile]) {
    await request(ws, "sessions.messages.subscribe", { key });
  }
  await request(roster.ws, "sessions.subscribe");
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
  const mobileFrames = collectSessionRowFrames(mobile.ws);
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
          expect(streams[1]?.filter((frame) => frame.event === "session.message")).toHaveLength(13);
          await request(roster.ws, "sessions.subscribe", { includeMessageBodies: true });
          fullBodiesFrom = expectDefined(streams[1], "legacy stream").length;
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
          for (const message of messages) {
            let received: Promise<unknown> | undefined;
            await persistSessionTranscriptTurn(target, {
              touchSessionEntry: true,
              runId,
              messages: [message],
              onMessageCommitted: ({ messageId }) => {
                received = onceMessage(
                  legacy.ws,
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
  let rosterIndex = 0;
  const disposeDom = installRosterDom();
  let disposeConsumers = () => {};
  onTestFinished(() => {
    disposeConsumers();
    disposeDom();
  });
  const { createSessionRowDeltaConsumers } =
    await import("../../ui/src/test-helpers/session-row-delta-consumers.ts");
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
  expect(mobileFrames).toHaveLength(baseline.length);
  const referenced = mobileFrames
    .map((frame) => asOptionalRecord(frame.payload))
    .find(
      (payload) => Array.isArray(payload?.sessionFieldRefs) && payload.sessionFieldRefs.length > 0,
    );
  expect(referenced?.session).toMatchObject({
    key: expect.any(String),
    sessionId: expect.any(String),
  });
  const mobileDecoder = new GatewayChatEvents(reconnect);
  const resolvedMobile = resolveLegacyAncestorRefs(
    mobileFrames.map((frame) => decodeFrame(mobileDecoder, frame)),
  );
  for (const [index, frame] of encoded.entries()) {
    expect(resolvedMobile[index]?.payload).toEqual(resolvedBaseline[index]?.payload);
    const original = expectDefined(baseline[index], "corresponding legacy frame");
    patches += JSON.stringify(frame.payload).includes('"base":') ? 1 : 0;
    const decoded = decodeFrame(decoder, frame);
    expect(withoutAncestorRevisions(decoded.payload), `frame ${index} ${frame.event}`).toEqual(
      resolvedBaseline[index]?.payload,
    );
    const body = asOptionalRecord(asOptionalRecord(original.payload)?.message);
    const row = asOptionalRecord(asOptionalRecord(decoded.payload)?.session);
    if (
      index < fullBodiesFrom &&
      frame.event === "session.message" &&
      row?.hasActiveRun === true &&
      (body?.role === "custom" || body?.role === "toolResult")
    ) {
      consumers[0]?.apply(decoded);
      consumers[1]?.apply(original);
      expect(consumers[0]?.snapshot()).toEqual(consumers[1]?.snapshot());
      continue;
    }
    const rosterFrame = expectDefined(rosterFrames[rosterIndex++], "corresponding roster frame");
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
  expect(rosterFrames).toHaveLength(rosterIndex);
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
  await closeSessionRowSocket(mobile.ws);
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
test("skips off-chat tool receipts on a 60-client roster and delivers every terminal row", async () => {
  const keys = Array.from({ length: 20 }, (_, i) => `agent:main:roster-work-count-${i}`);
  const caps = ["roster-message-bodies-optional"];
  const exact = await Promise.all(keys.map(() => harness.openClient({ caps })));
  const legacy = await Promise.all(Array.from({ length: 5 }, () => harness.openClient()));
  const full = await harness.openClient({ caps });
  const roster = await Promise.all(Array.from({ length: 34 }, () => harness.openClient({ caps })));
  const clients = [...exact, ...legacy, full, ...roster];
  onTestFinished(async () => {
    await Promise.all(clients.map(({ ws }) => closeSessionRowSocket(ws)));
  });
  for (const key of keys) {
    await request(exact[0]!.ws, "sessions.create", { key });
  }
  const targets = await Promise.all(keys.map(sessionTarget));
  await Promise.all([
    ...exact.map(({ ws }, i) => request(ws, "sessions.messages.subscribe", { key: keys[i] })),
    ...[...legacy, ...roster].map(({ ws }) => request(ws, "sessions.subscribe")),
    request(full.ws, "sessions.subscribe", { includeMessageBodies: true }),
  ]);
  const captured = clients.map(({ ws }) => {
    const raw: string[] = [];
    const frames = collectSessionRowFrames(ws, raw);
    const seenAt = new Map<string, number>();
    let previous: EventFrame | undefined;
    ws.on("message", () => {
      const frame = frames.at(-1);
      if (frame !== previous && frame && isRecord(frame.payload)) {
        const id =
          frame.payload.phase === "end" ? frame.payload.sessionKey : frame.payload.messageId;
        if (typeof id === "string") {
          seenAt.set(id, performance.now());
        }
      }
      previous = frame;
    });
    return { frames, raw, seenAt };
  });
  const runIds = keys.map((_, i) => `roster-work-count-run-${i}`);
  onTestFinished(() => runIds.forEach((id) => clearAgentRunContext(id)));
  targets.forEach((target, i) => {
    registerAgentRunContext(runIds[i]!, {
      sessionKey: target.sessionKey,
      agentId: target.agentId,
      sessionId: target.sessionId,
      projectSessionActive: true,
    });
  });
  const cpuStart = process.threadCpuUsage();
  const receipts = await pLimit(4).map(targets, async (target, i) => {
    const commits: { id: string; at: number; hidden: boolean }[] = [];
    const runId = runIds[i]!;
    const ws = exact[i]!.ws;
    const emit = async (
      entry: Parameters<typeof persistSessionTranscriptTurn>[1]["messages"][number],
      hidden = false,
    ) => {
      let seen: Promise<unknown> | undefined;
      const { sessionEntry } = await persistSessionTranscriptTurn(target, {
        runId,
        touchSessionEntry: true,
        messages: [entry],
        onMessageCommitted: ({ messageId }) => {
          commits.push({ id: messageId, at: performance.now(), hidden });
          const observer = hidden ? legacy[i % legacy.length]!.ws : ws;
          seen = onceMessage(observer, (frame) => frame.payload?.messageId === messageId);
          void seen.catch(() => undefined);
        },
      });
      await expectDefined(seen, "committed transcript update");
      return expectDefined(sessionEntry, "committed session row").updatedAt;
    };
    await emit(transcriptEvent(`user-${i}`, "user", textContent("Check the synthetic fixtures")));
    await emit(
      transcriptEvent(`call-${i}`, "assistant", [
        { type: "toolCall", id: `tool-${i}`, name: "read", arguments: { path: "fixture.txt" } },
      ]),
    );
    let updatedAt = 0;
    for (let step = 0; step < 6; step++) {
      const content = textContent(`Fixture output ${i}/${step}. `.repeat(100));
      const hidden = (step === 3 || step === 5) && i % 2 === 0;
      updatedAt = await emit(
        step % 2 === 0 || hidden
          ? transcriptEvent(`result-${i}-${step}`, "toolResult", content, {
              toolName: "read",
              toolCallId: `tool-${i}`,
              isError: false,
              ...(hidden ? { display: false } : {}),
            })
          : {
              eventId: `nested-${i}-${step}`,
              message: createNestedToolActivity({
                runId,
                scopeId: `scope-${i}`,
                startOrder: step,
                afterEntryId: null,
                parentToolCallId: `tool-${i}`,
                toolCallId: `nested-${i}-${step}`,
                toolName: "read",
                input: { path: "fixture.txt" },
                result: { content },
                isError: false,
                startedAt: Date.now(),
                timestamp: Date.now(),
              }),
            },
        hidden,
      );
    }
    emitAgentEvent({
      runId,
      sessionKey: target.sessionKey,
      agentId: target.agentId,
      stream: "lifecycle",
      data: { phase: "end", endedAt: Date.now() },
    });
    return { commits, updatedAt };
  });
  const rosterObservers = captured.slice(-roster.length);
  await vi.waitFor(
    () => {
      for (const observer of rosterObservers) {
        for (const key of keys) {
          expect(observer.seenAt.has(key)).toBe(true);
        }
      }
    },
    { interval: 10, timeout: 4_000 },
  );
  const cpu = process.threadCpuUsage(cpuStart);
  const rosterFrames = rosterObservers.flatMap(({ frames }) => frames);
  const rosterChangeFrames = rosterFrames.filter(({ event }) => event === "sessions.changed");
  const maxSidebarStalenessMs = Math.max(
    ...rosterObservers.flatMap(({ seenAt }) =>
      receipts.flatMap(({ commits }, index) => {
        let next = expectDefined(seenAt.get(keys[index]!), "terminal receipt");
        return commits.toReversed().map(({ id, at }) => {
          next = seenAt.get(id) ?? next;
          return next - at;
        });
      }),
    ),
  );
  console.info("roster-work-count", {
    frames: captured.reduce((count, stream) => count + stream.raw.length, 0),
    jsonBytes: captured.reduce(
      (count, stream) =>
        count + stream.raw.reduce((bytes, raw) => bytes + Buffer.byteLength(raw), 0),
      0,
    ),
    rosterMessageFrames: rosterFrames.filter(({ event }) => event === "session.message").length,
    rosterChangeFrames: rosterChangeFrames.length,
    threadCpuMs: (cpu.user + cpu.system) / 1_000,
    maxSidebarStalenessMs,
  });
  const messageIds = (stream: (typeof captured)[number], key: string) =>
    stream.frames.flatMap((frame) =>
      isRecord(frame.payload) &&
      frame.payload.sessionKey === key &&
      typeof frame.payload.messageId === "string"
        ? [frame.payload.messageId]
        : [],
    );
  for (const [i, key] of keys.entries()) {
    const { commits, updatedAt } = receipts[i]!;
    for (const { frames } of rosterObservers) {
      const final = frames.find(
        ({ payload }) => isRecord(payload) && payload.sessionKey === key && payload.phase === "end",
      );
      expect(final?.payload).toMatchObject({ session: { key, updatedAt: expect.any(Number) } });
      expect(
        Number(asOptionalRecord(asOptionalRecord(final?.payload)?.session)?.updatedAt),
      ).toBeGreaterThanOrEqual(updatedAt);
    }
    expect(messageIds(captured[i]!, key)).toEqual(
      commits.filter(({ hidden }) => !hidden).map(({ id }) => id),
    );
    for (const stream of captured.slice(exact.length, exact.length + legacy.length + 1)) {
      expect(messageIds(stream, key)).toEqual(commits.map(({ id }) => id));
    }
  }
  expect(rosterFrames.filter(({ event }) => event === "session.message")).toHaveLength(
    roster.length * keys.length * 2,
  );
  expect(rosterChangeFrames).toHaveLength(roster.length * keys.length);
}, 45_000);

test("roster frames omit custom bodies unless the client subscribed exactly or requested bodies", async () => {
  const key = "agent:main:roster-custom-bodies";
  const clients = await Promise.all([
    harness.openClient(),
    harness.openClient(),
    harness.openClient(),
  ]);
  onTestFinished(async () => {
    await Promise.all(clients.map(({ ws }) => closeSessionRowSocket(ws)));
  });
  const [roster, full, exact] = clients.map(({ ws }) => ws) as [WebSocket, WebSocket, WebSocket];
  await request(roster, "sessions.create", { key });
  await Promise.all([
    request(roster, "sessions.subscribe"),
    request(full, "sessions.subscribe", { includeMessageBodies: true }),
    // The Android open chat sends this exact subscription.
    request(exact, "sessions.messages.subscribe", {
      key,
      agentId: "main",
      subscriptionId: "android-chat",
    }),
  ]);
  const target = await sessionTarget(key);
  const deliver = async (
    entry: Parameters<typeof persistSessionTranscriptTurn>[1]["messages"][number],
  ) => {
    let seen: Promise<{ payload?: unknown }[]> | undefined;
    await persistSessionTranscriptTurn(target, {
      touchSessionEntry: true,
      runId: "roster-custom-run",
      messages: [entry],
      onMessageCommitted: ({ messageId }) => {
        seen = Promise.all(
          [roster, full, exact].map((ws) =>
            onceMessage(
              ws,
              (frame) =>
                frame.event === "session.message" && frame.payload?.messageId === messageId,
            ),
          ),
        );
        void seen.catch(() => undefined);
      },
    });
    return (await expectDefined(seen, "session.message deliveries")).map(({ payload }) =>
      expectDefined(asOptionalRecord(payload), "session.message payload"),
    );
  };
  const custom = await deliver({
    eventId: "roster-custom-nested",
    message: createNestedToolActivity({
      runId: "roster-custom-run",
      scopeId: "roster-custom-scope",
      afterEntryId: null,
      startOrder: 0,
      parentToolCallId: "roster-custom-call",
      toolCallId: "roster-custom-call-nested",
      toolName: "read",
      input: { path: "fixture.txt" },
      result: { content: textContent("Synthetic nested output.") },
      isError: false,
      startedAt: Date.now(),
      timestamp: Date.now(),
    }),
  });
  expect(custom[0]).not.toHaveProperty("message");
  expect(custom[0]).toMatchObject({ sessionKey: key });
  for (const payload of custom.slice(1)) {
    expect(payload.message).toMatchObject({ role: "custom" });
  }
  const [rosterUser] = await deliver(
    transcriptEvent("roster-custom-user", "user", textContent("Synthetic question")),
  );
  expect(rosterUser?.message).toMatchObject({ role: "user" });
});
