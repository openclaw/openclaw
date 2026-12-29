import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import type { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import { installQueueRuntimeErrorSilencer } from "../../auto-reply/reply/queue.test-helpers.js";
import {
  listSessionPendingInputs,
  loadSessionEntry,
} from "../../config/sessions/session-accessor.js";
import {
  areDiagnosticsEnabledForProcess,
  onTrustedInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPayload,
} from "../../infra/diagnostic-events.js";
import {
  getGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import type { ReplyBackendMessageInjectionV2 } from "../../sessions/session-controller.contracts.js";
import {
  createReplyOperation,
  bindSessionControllerSourceTurnId,
} from "../../sessions/session-controller.js";
import {
  captureSessionControllerSettlement,
  captureSessionTarget,
} from "../../sessions/session-controller.lifecycle.js";
import { retireSessionControllerInput } from "../../sessions/session-controller.mailbox-source.js";
import { reserveSessionControllerSource } from "../../sessions/session-controller.mailbox.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { getGatewayLifecycleRuntime } from "../server-lifecycle-runtime-context.js";
import {
  dispatchInboundMessageMock,
  gatewayReplyMock,
  installGatewayTestHooks,
  mockGetReplyFromConfigOnce,
  onceMessage,
  rpcReq,
  testState,
  writeSessionStore,
} from "../test-helpers.js";
import { installConnectedControlUiServerSuite } from "../test-with-server.js";
import * as chatSendDiagnostics from "./chat-send-diagnostics.js";

installGatewayTestHooks({ scope: "suite" });
installQueueRuntimeErrorSilencer();

const SESSION_KEY = "agent:main:main";
const SOURCE_TURN_ID = "source-failclosed-1";

type ChatWirePayload = {
  runId?: string;
  state?: string;
  message?: { text?: string; content?: unknown };
};

let ws: WebSocket;
let sessionStoreDir: string | undefined;
let liveOperation: ReturnType<typeof createReplyOperation> | undefined;

installConnectedControlUiServerSuite((started) => {
  ws = started.ws;
});

function clearLiveOperation() {
  if (liveOperation) {
    try {
      liveOperation.complete();
    } catch {}
    liveOperation = undefined;
  }
}

beforeEach(() => {
  dispatchInboundMessageMock.mockReset();
  dispatchInboundMessageMock.mockImplementation(async (params: unknown) => {
    const { dispatcher } = params as Parameters<typeof dispatchInboundMessage>[0];
    dispatcher.sendFinalReply({ text: "after-fix follow-up reply" });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
    return { queuedFinal: true, counts: { final: 1, block: 0, tool: 0 } };
  });
});

afterEach(async () => {
  const sessionKey = liveOperation?.key;
  const settled =
    sessionKey && testState.sessionStorePath
      ? captureSessionControllerSettlement({
          scope: testState.sessionStorePath,
          identities: [sessionKey],
        })
      : undefined;
  clearLiveOperation();
  await settled;
});

async function seedActiveTurn(params: { sourceTurnId?: string }) {
  const sessionKey = SESSION_KEY;
  const sessionId = "session-steer";
  sessionStoreDir ??= await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-iso-gw-"));
  testState.sessionStorePath = path.join(sessionStoreDir, "sessions.json");
  await writeSessionStore({
    entries: {
      [sessionKey]: {
        sessionId,
        updatedAt: Date.now(),
      },
    },
  });
  const runtime = getGatewayLifecycleRuntime();
  const resolveGatewayContext = runtime && getGatewayContextResolver(runtime);
  if (!resolveGatewayContext) {
    throw new Error("Expected the suite Gateway runtime owner");
  }
  const operation = withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
    createReplyOperation({
      sessionKey,
      sessionId,
      agentId: "main",
      target: captureSessionTarget({
        storeScope: testState.sessionStorePath!,
        sessionKey,
        incarnation: sessionId,
        agentId: "main",
      }),
      resetTriggered: false,
    }),
  );
  liveOperation = operation;
  const fingerprint = "isolated-steer-authority";
  operation.bindToolAuthoritySnapshot({
    fingerprint: () => fingerprint,
    project: () => fingerprint,
  });
  operation.bindToolAuthorityRoute({ provider: "test-provider", model: "test-model" });
  const queueMessage = vi.fn<ReplyBackendMessageInjectionV2["queueMessage"]>(
    async (_text, _options, assertCurrent) => {
      assertCurrent();
    },
  );
  operation.setPhase("running");
  operation.attachBackend({
    kind: "embedded",
    runId: "live-run-steer",
    supportsTranscriptCommitWait: true,
    toolAuthorityFingerprint: fingerprint,
    cancel: () => {},
    isStreaming: () => false,
    messageInjectionV2: { version: 2, isAvailable: () => true, queueMessage },
  });
  if (params.sourceTurnId) {
    bindSessionControllerSourceTurnId(operation, params.sourceTurnId);
  }
  return queueMessage;
}

afterAll(async () => {
  clearLiveOperation();
  try {
    if (sessionStoreDir) {
      await closeOpenClawAgentDatabasesAsync(sessionStoreDir);
      await fs.rm(sessionStoreDir, { recursive: true, force: true }).catch(() => undefined);
      sessionStoreDir = undefined;
    }
  } finally {
    testState.sessionStorePath = undefined;
  }
});

describe("ordinary steering isolated-gateway proof", () => {
  it("saves a new Goal and steers its objective into the active turn once", async ({ signal }) => {
    const queueMessage = await seedActiveTurn({ sourceTurnId: SOURCE_TURN_ID });
    const injected = createDeferred();
    const request = {
      sessionKey: SESSION_KEY,
      sessionId: "session-steer",
      message: "/status is literal goal text",
      idempotencyKey: "start-goal-while-running",
      intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() },
    };
    const readGoal = () =>
      loadSessionEntry({
        agentId: "main",
        sessionKey: request.sessionKey,
        storePath: testState.sessionStorePath!,
      })?.goal;
    const observedGoals: ReturnType<typeof readGoal>[] = [];
    queueMessage.mockImplementation(async (_text, options, assertCurrent) => {
      assertCurrent();
      observedGoals.push(readGoal());
      options?.onQueueAccepted?.(true);
      await options?.userTurnTranscriptRecorder?.persistApproved();
      injected.resolve();
    });

    const started = await rpcReq(ws, "chat.send", request);
    expect(started).toMatchObject({
      ok: true,
      payload: { status: "started", runId: request.idempotencyKey, sessionId: request.sessionId },
    });
    const goal = readGoal();
    expect(goal).toMatchObject({ status: "active", objective: request.message });
    await expect
      .poll(() => queueMessage.mock.calls.map(([text]) => text), { timeout: 1_500 })
      .toEqual([request.message]);
    await withinTest(injected.promise, signal);
    expect(observedGoals).toEqual([goal]);
    expect(queueMessage.mock.calls[0]?.[1]?.allowPendingUserInputAnswer).toBe(false);
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();

    const replay = await rpcReq(ws, "chat.send", request);
    expect(replay).toMatchObject({ ok: true, payload: { runId: request.idempotencyKey } });
    expect(readGoal()?.id).toBe(goal?.id);
    expect(queueMessage).toHaveBeenCalledOnce();
  });

  it("acknowledges ordered durable steers and classifies their delayed completion as steering", async ({
    signal,
  }) => {
    const queueMessage = await seedActiveTurn({
      sourceTurnId: SOURCE_TURN_ID,
    });
    const older = reserveSessionControllerSource(SESSION_KEY, {
      policy: { mode: "followup" },
      target: captureSessionTarget({
        storeScope: testState.sessionStorePath!,
        sessionKey: SESSION_KEY,
        incarnation: "session-steer",
        agentId: "main",
      }),
    });
    expect(older.mailbox.owner.active).toBe(liveOperation);
    const commit = createDeferred();
    const commitsEntered = createDeferred();
    type PhaseEvent = Extract<DiagnosticEventPayload, { type: "diagnostic.phase.completed" }>;
    const reported = createDeferred<PhaseEvent>();
    const phases: PhaseEvent[] = [];
    const previousDiagnostics = areDiagnosticsEnabledForProcess();
    setDiagnosticsEnabledForProcess(true);
    const stop = onTrustedInternalDiagnosticEvent(
      (event) => {
        if (event.type !== "diagnostic.phase.completed") {
          return;
        }
        phases.push(event);
        if (event.name === "chat.send.runAdmission" && event.details?.stage === "steer") {
          reported.resolve(event);
        }
      },
      { include: ["diagnostic.phase.completed"] },
    );
    let clock = 0;
    const realNow = performance.now.bind(performance);
    const now = vi.spyOn(performance, "now").mockImplementation(() => realNow() + clock);
    const runIds = ["ordered-steer-first", "ordered-steer-second"];
    const messages = ["First synthetic steering input.", "Second synthetic steering input."];
    const startDiagnostics = chatSendDiagnostics.startChatSendDiagnostics;
    let enteredCommits = 0;
    const observeDiagnostics = vi
      .spyOn(chatSendDiagnostics, "startChatSendDiagnostics")
      .mockImplementation((log) => {
        const diagnostics = startDiagnostics(log);
        const startScope = diagnostics.scope;
        diagnostics.scope = (phase) => {
          const scope = startScope(phase);
          if (scope && phase === "detail.run_admission.steer_settlement.active_run_accept") {
            const mark = scope.mark.bind(scope);
            scope.mark = (next) => {
              mark(next);
              if (
                next === "detail.run_admission.steer_settlement.active_run_commit" &&
                ++enteredCommits === runIds.length
              ) {
                commitsEntered.resolve();
              }
            };
          }
          return scope;
        };
        return diagnostics;
      });
    queueMessage.mockImplementation(async (_text, options, assertCurrent) => {
      assertCurrent();
      options?.onQueueAccepted?.(true);
      await commit.promise;
      assertCurrent();
      await options?.userTurnTranscriptRecorder?.persistApproved();
    });
    try {
      for (const [index, runId] of runIds.entries()) {
        const response = await rpcReq(ws, "chat.send", {
          sessionKey: SESSION_KEY,
          message: messages[index],
          idempotencyKey: runId,
          queueMode: "steer",
        });
        expect(response).toMatchObject({ ok: true, payload: { status: "started", runId } });
      }
      expect(queueMessage).not.toHaveBeenCalled();
      expect(
        await listSessionPendingInputs({
          agentId: "main",
          sessionKey: SESSION_KEY,
          sessionId: "session-steer",
          storePath: testState.sessionStorePath!,
        }),
      ).toMatchObject({
        items: runIds.map((runId) => ({ runId, state: "queued" })),
        total: 2,
      });
      retireSessionControllerInput(older);
      await withinTest(commitsEntered.promise, signal);
      expect(queueMessage.mock.calls.map(([text]) => text)).toEqual(messages);
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      clock = 120_001;
      commit.resolve();
      const report = await withinTest(reported.promise, signal);
      expect(report).toMatchObject({
        name: "chat.send.runAdmission",
        details: { stage: "steer" },
      });
      expect(report.durationMs).toBeGreaterThanOrEqual(clock);
      expect(runIds).toContain(report.details?.runId);
      await waitForDiagnosticEventsDrained();
      const settlement = phases.find(
        (event) =>
          event.name === "chat.send.detail.run_admission.steer_settlement" &&
          event.details?.runId === report.details?.runId,
      );
      expect(settlement).toMatchObject({ details: { stage: "steer" } });
      const settlementChild = (name: string) =>
        phases.find(
          (event) =>
            event.name === `chat.send.detail.run_admission.steer_settlement.${name}` &&
            event.details?.runId === report.details?.runId,
        );
      expect(settlementChild("active_run_accept")).toMatchObject({ details: { stage: "steer" } });
      expect(settlementChild("active_run_accept")?.durationMs).toBeLessThan(clock);
      expect(settlementChild("active_run_commit")?.durationMs).toBeGreaterThanOrEqual(clock);
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    } finally {
      retireSessionControllerInput(older);
      commit.resolve();
      observeDiagnostics.mockRestore();
      now.mockRestore();
      stop();
      setDiagnosticsEnabledForProcess(previousDiagnostics);
    }
  });
});

it(
  "keeps public chat.send runnable when sessions.patch marks the conversation read",
  { timeout: 30_000 },
  async ({ signal }) => {
    const sessionKey = "agent:main:read-ack-admission";
    const sessionId = "read-ack-session";
    sessionStoreDir ??= await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-iso-gw-"));
    testState.sessionStorePath = path.join(sessionStoreDir, "sessions.json");
    await writeSessionStore({ entries: { [sessionKey]: { sessionId, updatedAt: Date.now() } } });
    dispatchInboundMessageMock.mockReset();
    gatewayReplyMock.mockClear();
    const replyText = "Accepted prompt completed after its read acknowledgement";
    mockGetReplyFromConfigOnce(async () => ({ text: replyText }));

    const gate = createEnteredGate();
    const markerQueued = createDeferred();
    const entries = await import("../../config/sessions/session-accessor.sqlite-entry.js");
    const read = entries.loadSessionEntryForAdmission;
    const readSpy = vi
      .spyOn(entries, "loadSessionEntryForAdmission")
      .mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        await gate.hold();
        return result;
      });
    const lifecycle = await import("../../sessions/session-controller.lifecycle.js");
    const mutate = lifecycle.runSessionMutation;
    const mutationSpy = vi.spyOn(lifecycle, "runSessionMutation").mockImplementation((params) => {
      const result = mutate(params);
      if (params.kind === "read-marker") {
        markerQueued.resolve();
      }
      return result;
    });
    const runId = randomUUID();
    const final = onceMessage<{ type: string; event?: string; payload?: ChatWirePayload }>(
      ws,
      (frame) =>
        frame.type === "event" &&
        frame.event === "chat" &&
        frame.payload?.runId === runId &&
        frame.payload.state === "final",
      25_000,
    );
    let patch: ReturnType<typeof rpcReq> | undefined;
    try {
      const accepted = await rpcReq(ws, "chat.send", {
        sessionKey,
        message: "Synthetic read-acknowledgement overlap",
        idempotencyKey: runId,
      });
      expect(accepted).toMatchObject({ ok: true, payload: { status: "started", runId } });
      await withinTest(gate.entered, signal);
      patch = rpcReq(ws, "sessions.patch", { key: sessionKey, unread: false });
      await withinTest(markerQueued.promise, signal);
      gate.release();
      expect(await withinTest(patch, signal)).toMatchObject({ ok: true });
      expect((await withinTest(final, signal)).payload).toMatchObject({
        message: { content: [{ text: expect.stringContaining(replyText) }] },
      });
      await captureSessionControllerSettlement({
        scope: testState.sessionStorePath!,
        identities: [sessionKey],
      });
      const duplicate = await rpcReq(ws, "chat.send", {
        sessionKey,
        message: "Synthetic read-acknowledgement overlap",
        idempotencyKey: runId,
      });
      expect(duplicate).toMatchObject({ ok: true });
      expect(gatewayReplyMock).toHaveBeenCalledOnce();
      expect(
        await listSessionPendingInputs({
          agentId: "main",
          sessionKey,
          sessionId,
          storePath: testState.sessionStorePath!,
        }),
      ).toMatchObject({ total: 0 });
    } finally {
      gate.release();
      await Promise.allSettled([patch, final]);
      readSpy.mockRestore();
      mutationSpy.mockRestore();
    }
  },
);
