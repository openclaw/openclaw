import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import type { AgentCommandOpts } from "../agents/command/types.js";
import type { EmbeddedAgentRunResult } from "../agents/embedded-agent.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { resolveAgentRunErrorLifecycleFields } from "../agents/run-termination.js";
import { listRunsForControllerFromRuns } from "../agents/subagents/registry/subagent-registry-queries.js";
import { loadSubagentRegistryFromSqlite } from "../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import {
  createCanonicalSubagentRunFixture,
  settleSubagentRegistryPersistenceWork,
} from "../agents/subagents/registry/subagent-registry.persistence.test-support.js";
import {
  addSubagentRunForTests,
  getSubagentRunByChildSessionKey,
  releaseSubagentRun,
} from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { captureRuntimeConfigAsyncReader, writeConfigFile } from "../config/config.js";
import * as sessionAccessor from "../config/sessions/session-accessor.js";
import * as pendingInputs from "../config/sessions/session-accessor.pending-inputs.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import {
  getCurrentSessionControllerOwner,
  runSessionMutation,
  SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
} from "../sessions/session-controller.lifecycle.js";
import type { RpcSourceRef } from "../sessions/session-controller.rpc-sources.js";
import { listRpcSourceEntries } from "../sessions/session-controller.rpc-sources.js";
import { markReplyOperationExecutionStarted } from "../sessions/session-controller.state.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  ensureSessionInputCompletionsSchema,
  ensureSessionPendingInputsSchema,
} from "../state/openclaw-agent-pending-inputs-schema.js";
import { setAbortedAgentDedupeEntries } from "./agent-turn/agent-dedupe.js";
import { waitForChatAbortControllerRemoval } from "./chat-abort-lifecycle-internal.js";
import * as chatAbort from "./chat-abort.js";
import { refusePendingInputCommit } from "./pending-input-commit.test-support.js";
import { createTestGate } from "./server-close.lifecycle.test-support.js";
import { dispatchGatewayMethodInProcess } from "./server-plugin-in-process-dispatch.js";
import { captureGatewayKernel } from "./server.capture-kernel.test-support.js";
import { startGatewayServerHarness, type GatewayServerHarness } from "./server.e2e-ws-harness.js";
import { registerPrivateCompletionStopTests } from "./server.private-completion.stop.test-support.js";
import { loadSessionEntryAsync } from "./session-entry-load.test-support.js";
import * as lifecycleState from "./session-lifecycle-state.js";
import { captureGatewayScopeMatcher } from "./session-runtime-scope.js";
import { withSessionSendDelivery } from "./session-send-delivery.js";
import {
  agentCommandMock,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  testState,
  writeSessionStore,
} from "./test-helpers.js";

describe("peer message processing receipts", () => {
  let harness: GatewayServerHarness;
  let kernel: Awaited<ReturnType<(typeof import("./server-kernel.js"))["createGatewayKernel"]>>;
  let sequence = 0;
  let sessionKey: string;
  let sessionId: string;
  let runId: string;
  let storePath: string;

  async function start() {
    const config = await captureRuntimeConfigAsyncReader()();
    await writeConfigFile({
      ...config,
      gateway: {
        ...config.gateway,
        controlUi: {
          ...config.gateway?.controlUi,
          allowedOrigins: ["http://private-completion.test"],
        },
      },
    });
    kernel = await captureGatewayKernel(async () => {
      harness = await startGatewayServerHarness();
    });
  }
  installGatewayTestHooks({ scope: "suite", setup: start, cleanup: async () => harness?.close() });
  beforeEach(async () => {
    sequence += 1;
    sessionKey = `agent:main:private-receipt-${sequence}`;
    sessionId = `private-parent-${sequence}`;
    runId = `announce:private-child-${sequence}`;
    storePath = path.join(
      process.env.OPENCLAW_STATE_DIR!,
      "agents",
      "main",
      "sessions",
      "sessions.json",
    );
    testState.sessionStorePath = storePath;
    await writeSessionStore({ entries: { [sessionKey]: { sessionId, updatedAt: Date.now() } } });
    agentCommandMock.mockReset();
    await prepareGatewayReplyRuntimeForTest();
  });
  const resolveGatewayContext = () =>
    expectDefined(kernel.gatewayRequestContext.resolveGatewayContext, "Gateway owner");
  const source = (targetRunId = runId) => {
    const matchesGateway = captureGatewayScopeMatcher(resolveGatewayContext());
    return listRpcSourceEntries().find(
      ([id, entry]) =>
        id === targetRunId &&
        entry.input.target?.storeScope === storePath &&
        matchesGateway(entry.input),
    )?.[1];
  };
  const scope = () => ({ agentId: "main", sessionKey, sessionId, storePath });
  const database = () => openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope())));
  const rows = (table: "session_input_completions" | "session_pending_inputs") =>
    database().db.prepare(`SELECT * FROM ${table} WHERE session_id = ?`).all(sessionId);
  const completions = () => rows("session_input_completions");
  const pending = () => rows("session_pending_inputs");
  const transcript = () => sessionAccessor.loadTranscriptEventsSync(scope());
  const peerSessionKey = "agent:main:synthetic-peer";
  const gatewayContext = () => kernel.gatewayRequestContext;
  const rpcOptions = () => ({
    forceSyntheticClient: true,
    operatorRoleActor: { kind: "system" as const },
    resolveGatewayContext: gatewayContext,
  });
  const dispatch = (
    message = "Synthetic private child marker",
    onAccepted?: () => void,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ) =>
    withSessionSendDelivery(
      {
        delivery: {
          version: 1,
          runId,
          source: { agentId: "main", sessionKey: peerSessionKey, sessionId: "synthetic-peer" },
          target: { agentId: "main", sessionKey, sessionId },
          sandboxed: false,
          message,
        },
      },
      () =>
        dispatchGatewayMethodInProcess<Record<string, unknown>>(
          "agent",
          {
            sessionKey,
            expectedExistingSessionId: sessionId,
            idempotencyKey: runId,
            message,
            deliver: false,
            inputProvenance: {
              kind: "inter_session",
              sourceTool: "sessions_send",
              sourceSessionKey: peerSessionKey,
            },
          },
          { ...rpcOptions(), expectFinal: true, onAccepted, ...options },
        ),
    );
  const processed = { status: "ok", inputProcessingCompleted: true };
  const completionOutcome = () => JSON.parse(String(completions()[0]?.outcome_json));
  const hasFailureNotice = () =>
    transcript().some((event) => JSON.stringify(event).includes("run-failed-before-reply"));
  const observe = <T>(promise: Promise<T>) =>
    promise.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
  async function expectDrained(targets: Array<{ runId: string; entry: RpcSourceRef }>) {
    expect(
      await waitForChatAbortControllerRemoval({
        targets,
        timeoutMs: SESSION_CONTROLLER_DRAIN_TIMEOUT_MS,
      }),
    ).toBe(true);
  }
  const abortQueued = (targets: Array<{ runId: string; entry: RpcSourceRef }>) => {
    const entry = expectDefined(source(), "queued cancellation owner");
    targets.push({ runId, entry });
    return chatAbort.abortChatRunById(kernel.gatewayRequestContext, {
      diagnosticReason: "timeout",
      runId,
      expectedEntry: entry,
      stopReason: "timeout",
    });
  };
  async function restart() {
    const previousDedupe = kernel.gatewayRequestContext.dedupe;
    await harness.close();
    closeOpenClawAgentDatabasesForTest();
    await start();
    await prepareGatewayReplyRuntimeForTest({ force: true });
    expect(kernel.gatewayRequestContext.dedupe).not.toBe(previousDedupe);
  }
  const recorder = (input: unknown) => {
    const command = input as AgentCommandOpts;
    expect(command).toMatchObject({ deliver: false, sessionId });
    return expectDefined(command.userTurnTranscriptRecorder, "peer message recorder");
  };
  const agentResult = (meta: Partial<EmbeddedAgentRunResult["meta"]> = {}) =>
    ({ payloads: [], meta: { durationMs: 1, ...meta } }) satisfies EmbeddedAgentRunResult;
  const expectProcessed = async (calls = 1) => {
    expect(await dispatch()).toMatchObject(processed);
    expect(agentCommandMock).toHaveBeenCalledTimes(calls);
  };

  const fixture = () => ({
    kernel,
    context: kernel.gatewayRequestContext,
    sequence,
    sessionKey,
    sessionId,
    runId,
    storePath,
    completions,
    pending,
    transcript,
    recorder,
    dispatch,
    restart,
    source,
    agentCommandMock,
  });
  async function processPeerInput(input: unknown) {
    await recorder(input).persistApproved();
    return agentResult({ terminalReply: { disposition: "silent" } });
  }

  it.each(["rpc", "stop"])(
    "preserves only a matching intentional pre-admission stop: %s",
    async (reason) => {
      setAbortedAgentDedupeEntries({
        dedupe: kernel.gatewayRequestContext.dedupe,
        keys: [`agent:${runId}`],
        runId,
        agentId: "main",
        sessionKey,
        stopReason: reason,
      });
      expect(await dispatch()).toMatchObject({ status: "timeout", stopReason: reason });
      expect(agentCommandMock).not.toHaveBeenCalled();
      expect(pending()).toEqual([]);
      expect(completions()).toEqual([]);
      expect(await dispatch()).toMatchObject({ status: "timeout", stopReason: reason });
      expect(agentCommandMock).not.toHaveBeenCalled();
    },
  );

  it.each(["handled-hook", "yielded", "operator-stop"] as const)(
    "does not repeat settled parent work after restart before child delivery save (%s)",
    async (kind) => {
      const gate = createEnteredGate();
      const stopped = kind === "operator-stop";
      agentCommandMock.mockImplementationOnce(async (input) => {
        const command = input as AgentCommandOpts;
        const inputRecorder = stopped
          ? expectDefined(command.userTurnTranscriptRecorder, "private input recorder")
          : recorder(input);
        expect(completions()).toEqual([]);
        expect(pending()).toMatchObject([{ run_id: runId }]);
        if (stopped) {
          command.abortSignal?.addEventListener("abort", () => gate.release(), { once: true });
          await gate.wait();
          command.abortSignal?.throwIfAborted();
          throw new Error("Operator Stop must cancel this input before processing");
        }
        if (kind !== "handled-hook") {
          expect(await inputRecorder.persistApproved()).toMatchObject({ appended: true });
        }
        return agentResult(kind === "yielded" ? { yielded: true } : {});
      });
      if (stopped) {
        const observed = observe(dispatch());
        try {
          await gate.entered;
          expect(
            await dispatchGatewayMethodInProcess("chat.abort", { runId, sessionKey }, rpcOptions()),
          ).toMatchObject({ aborted: true });
        } finally {
          gate.release();
          await observed;
        }
        expect(await observed).toMatchObject({ value: { status: "timeout", stopReason: "rpc" } });
      } else {
        expect(await dispatch()).toMatchObject(processed);
      }
      expect(completions()).toMatchObject([{ run_id: runId, succeeded: stopped ? 0 : 1 }]);
      expect(pending()).toEqual([]);
      const committed = transcript();
      expect(JSON.stringify(committed).includes("Synthetic private child marker")).toBe(
        kind === "yielded",
      );
      expect(await dispatch()).toMatchObject(
        stopped ? { status: "timeout", stopReason: "rpc" } : processed,
      );
      await restart();
      expect(await dispatch()).toMatchObject(
        stopped ? { status: "error", stopReason: "rpc" } : processed,
      );
      expect(agentCommandMock).toHaveBeenCalledOnce();
      expect(transcript()).toEqual(committed);
      expect(pending()).toEqual([]);
      await expect(dispatch("changed child result")).rejects.toThrow("conflicts");
    },
  );

  it("preserves a paused owner when replaying a completed peer message", async () => {
    agentCommandMock.mockImplementationOnce(async (input) => {
      await recorder(input).persistApproved();
      return agentResult();
    });
    expect(await dispatch()).toMatchObject(processed);
    const completed = completions();
    expect(completed).toMatchObject([{ run_id: runId, succeeded: 1 }]);
    const committed = transcript();
    const previousRunId = `paused-after-${runId}`;
    const previous = createCanonicalSubagentRunFixture({
      runId: previousRunId,
      childSessionKey: sessionKey,
      requesterSessionKey: "agent:main:main",
      requesterDisplayKey: "main",
      task: "A later paused orchestration",
      cleanup: "keep",
      createdAt: Date.now(),
      startedAt: Date.now(),
      endedAt: Date.now(),
      pauseReason: "sessions_yield",
      expectsCompletionMessage: false,
    });
    await addSubagentRunForTests(previous);
    const paused = structuredClone(await getSubagentRunByChildSessionKey(sessionKey));
    const stored = listRunsForControllerFromRuns(
      loadSubagentRegistryFromSqlite(),
      "agent:main:main",
    );
    expect(paused).toMatchObject({ runId: previousRunId, pauseReason: "sessions_yield" });
    expect(stored.find((run) => run.runId === previousRunId)).toMatchObject({
      pauseReason: "sessions_yield",
    });
    kernel.gatewayRequestContext.dedupe.delete(`agent:${runId}`);
    try {
      expect(await dispatch()).toMatchObject(processed);
      expect(agentCommandMock).toHaveBeenCalledOnce();
      expect(await getSubagentRunByChildSessionKey(sessionKey)).toEqual(paused);
      expect(
        listRunsForControllerFromRuns(loadSubagentRegistryFromSqlite(), "agent:main:main"),
      ).toEqual(stored);
      expect(completions()).toEqual(completed);
      expect(transcript()).toEqual(committed);
      expect(pending()).toEqual([]);
    } finally {
      await releaseSubagentRun(previousRunId);
      await releaseSubagentRun(runId);
      await settleSubagentRegistryPersistenceWork();
    }
  });

  it("records a provider failure of a peer message as failed, not cancelled", async ({
    signal,
  }) => {
    const gate = createEnteredGate();
    let processingCount = 0;
    signal.addEventListener("abort", () => gate.release(), { once: true });
    agentCommandMock.mockImplementationOnce(async (input) => {
      const command = input as AgentCommandOpts;
      await gate.wait();
      try {
        markReplyOperationExecutionStarted(
          expectDefined(getCurrentSessionControllerOwner(), "admitted command owner"),
        );
        await command.onExecutionStarted?.();
        processingCount += 1;
        throw new Error("synthetic provider failure");
      } catch (error) {
        await lifecycleState.persistGatewaySessionLifecycleEvent({
          sessionKey,
          event: {
            runId,
            sessionId,
            ts: Date.now(),
            data: {
              phase: "error",
              error: error instanceof Error ? error.message : String(error),
              ...resolveAgentRunErrorLifecycleFields(error, command.abortSignal),
            },
          },
        });
        throw error;
      }
    });
    const observed = expect(dispatch(undefined, undefined, { signal })).rejects.toThrow(
      "synthetic provider failure",
    );
    await gate.entered;
    const active = expectDefined(source(runId), "private source");
    gate.release();
    await observed;
    await active.input.settlement.promise;
    await expectDrained([{ runId, entry: active }]);
    expect(source(runId)).toBeUndefined();
    expect(processingCount).toBe(1);
    expect.soft(hasFailureNotice()).toBe(true);
    expect.soft((await loadSessionEntryAsync(sessionKey)).entry?.status).toBe("failed");
    expect(kernel.gatewayRequestContext.dedupe.get(`agent:${runId}`)).toMatchObject({
      ok: false,
      payload: { status: "error" },
    });
    expect(completionOutcome()).toMatchObject({
      reason: "failed",
      error: "synthetic provider failure",
    });
  });

  it("settles a peer message queue timeout and the next message without caller-thread pending-input writes", async ({
    signal,
  }) => {
    const hostSql = observeHostDataSql();
    const gate = createEnteredGate();
    const stagePendingInput = pendingInputs.stageSessionPendingInput;
    const staging = vi
      .spyOn(pendingInputs, "stageSessionPendingInput")
      .mockImplementationOnce(async (...args) => {
        const receipt = await stagePendingInput(...args);
        await gate.wait();
        return receipt;
      });
    const aborted: Array<{ runId: string; entry: RpcSourceRef }> = [];
    let queued: ReturnType<typeof dispatch> | undefined;
    try {
      queued = dispatch();
      await createTestGate(signal)(
        gate.entered,
        queued,
        "Private input completed before reaching its pending-input staging boundary",
      );
      expect(abortQueued(aborted).aborted).toBe(true);
      gate.release();
      const timedOut = await queued;
      expect(timedOut).toMatchObject({ status: "timeout", stopReason: "timeout" });
      await expectDrained(aborted);
      expect(agentCommandMock).not.toHaveBeenCalled();
      expect(pending()).toMatchObject([{ run_id: runId, state: "cancelled" }]);
      runId = `${runId}-next`;
      agentCommandMock.mockImplementationOnce(processPeerInput);
      await expectProcessed();
      expect(completions()).toMatchObject([{ run_id: runId, succeeded: 1 }]);
      expect(
        hostSql.queries.filter((sql) =>
          /^\s*(?:insert|update|delete|replace)\b.*\b(?:session_pending_inputs|session_input_completions)\b/is.test(
            sql,
          ),
        ),
      ).toEqual([]);
    } finally {
      gate.release();
      await Promise.allSettled(queued ? [queued] : []);
      staging.mockRestore();
      hostSql.restore();
    }
  });

  it.for(["processed"] as const)(
    "keeps delayed peer message admission %s after the sender stops waiting",
    async (_outcome, { signal }) => {
      const gate = createEnteredGate();
      const mutation = withPluginRuntimeGatewayContextResolver(resolveGatewayContext(), () =>
        runSessionMutation({
          scope: storePath,
          identities: [sessionKey, sessionId],
          run: gate.wait,
        }),
      );
      await gate.entered;
      agentCommandMock.mockImplementationOnce(processPeerInput);
      const sourceRegistered = createDeferred<RpcSourceRef>();
      const registerChatAbortController = chatAbort.registerChatAbortController;
      const sourceRegistration = vi
        .spyOn(chatAbort, "registerChatAbortController")
        .mockImplementation((params) => {
          const registration = registerChatAbortController(params);
          if (params.runId === runId && registration.entry) {
            sourceRegistered.resolve(registration.entry);
          }
          return registration;
        });
      const requests = vi.spyOn(kernel.gatewayRequestContext, "trackExecution");
      const joinRequests = async () => {
        let joined = 0;
        while (joined < requests.mock.results.length) {
          const batch = requests.mock.results.slice(joined);
          joined += batch.length;
          await Promise.allSettled(
            batch.flatMap((result) => (result.type === "return" ? [result.value] : [])),
          );
        }
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const observation = dispatch(undefined, undefined, { timeoutMs: 200 });
      const timedOut = expect(observation).rejects.toThrow("gateway request timeout for agent");
      try {
        await createTestGate(signal)(
          sourceRegistered.promise,
          observation,
          "Announcement settled before its controller source was registered",
        );
        await vi.advanceTimersByTimeAsync(200);
        vi.useRealTimers();
        await timedOut;
        expect(await dispatch()).toMatchObject({ status: "in_flight", admissionPending: true });
        expect(agentCommandMock).not.toHaveBeenCalled();
        expect(completions()).toEqual([]);
        gate.release();
        await mutation;
        await joinRequests();
        expect(completions()).toMatchObject([{ run_id: runId, succeeded: 1 }]);
        await expectProcessed();
        expect(pending()).toEqual([]);
      } finally {
        vi.useRealTimers();
        gate.release();
        try {
          await Promise.allSettled([mutation, timedOut]);
          await joinRequests();
        } finally {
          requests.mockRestore();
          sourceRegistration.mockRestore();
        }
      }
    },
  );

  it.each(["admission", "queued-abort", "processed"] as const)(
    "publishes failure without a second run when the worker commit refuses %s",
    async (phase) => {
      ensureSessionPendingInputsSchema(database().db);
      ensureSessionInputCompletionsSchema(database().db);
      const refusal = refusePendingInputCommit({
        operation: phase === "admission" ? "stage" : "complete",
        message: "synthetic private transaction failure",
        sessionId,
        runId,
      });
      const aborted: Array<{ runId: string; entry: RpcSourceRef }> = [];
      let acceptedSource: RpcSourceRef | undefined;
      if (phase === "processed") {
        agentCommandMock.mockImplementation(processPeerInput);
      }
      try {
        await expect(
          dispatch(undefined, () => {
            if (phase === "queued-abort") {
              abortQueued(aborted);
            } else if (phase === "processed") {
              acceptedSource = source(runId);
            }
          }),
        ).rejects.toThrow("synthetic private transaction failure");
        if (phase === "processed") {
          await expectDefined(acceptedSource, "accepted private receipt source").input.settlement
            .promise;
        }
        await expectDrained(aborted);
        expect(source(runId)).toBeUndefined();
        if (phase === "processed") {
          expect(kernel.gatewayRequestContext.dedupe.get(`agent:${runId}`)).toMatchObject({
            ok: false,
            payload: { status: "error" },
          });
        } else {
          expect(agentCommandMock).not.toHaveBeenCalled();
          if (phase === "admission") {
            expect(pending()).toEqual([]);
          } else {
            expect(pending()).toMatchObject([{ state: "cancelled" }]);
          }
        }
        expect(completions()).toEqual([]);
      } finally {
        refusal.mockRestore();
      }
      if (phase === "admission") {
        agentCommandMock.mockImplementationOnce(processPeerInput);
        await expectProcessed();
        return;
      }
      await expect(dispatch()).rejects.toThrow("synthetic private transaction failure");
      expect(agentCommandMock).toHaveBeenCalledTimes(phase === "processed" ? 1 : 0);
    },
  );

  registerPrivateCompletionStopTests(fixture);
});
