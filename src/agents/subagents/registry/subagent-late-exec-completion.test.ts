import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./subagent-registry.mocks.shared.js";
import "./subagent-registry.persistence.mocks.test-support.js";

// oxfmt-ignore
import { useSubagentPersistenceFixture } from "./subagent-registry.persistence-fixture.test-support.js";
import { withinTest } from "../../../../test/helpers/promise.js";
import { runAgentTurnWithOutcome } from "../../../auto-reply/reply/agent-runner-execution-outcome.js";
import type { AgentTurnExecutionResult } from "../../../auto-reply/reply/agent-runner-execution.types.js";
import { createTestFollowupRun } from "../../../auto-reply/reply/agent-runner.test-fixtures.js";
import type { SessionEventExecution } from "../../../auto-reply/reply/session-event-contract.js";
import { createTypingSignaler } from "../../../auto-reply/reply/typing-mode.js";
import { createTypingController } from "../../../auto-reply/reply/typing.js";
import {
  appendTranscriptMessage,
  replaceSessionEntry,
  updateSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import { resolvePhysicalSessionStorePath } from "../../../config/sessions/session-store-path.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { OperatorRefusalError } from "../../../gateway/operator-refusal.js";
import { captureQueuedOperatorRecoverySource } from "../../../gateway/operator-run-recovery-source.js";
import * as recovery from "../../../gateway/operator-run-recovery.js";
import {
  createOperatorRecoveryFixture,
  pairedOperator,
} from "../../../gateway/operator-run-recovery.test-support.js";
import { readOperatorToolGatewayAuthority } from "../../../gateway/operator-tool-gateway-authority.js";
import { handleChatAbortRequestWithLifecycle } from "../../../gateway/server-methods/chat-abort-handler.js";
import {
  createChatAbortContext,
  invokeChatAbortHandler,
} from "../../../gateway/server-methods/chat.abort.test-helpers.js";
import { createContext } from "../../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { GatewayOperatorAccessUnavailableError } from "../../../infra/operator-authority-error.js";
import { sqliteWorkerOwnerProbe } from "../../../infra/sqlite-worker-owner-probe.test-support.js";
import { chatRef } from "../../../sessions/chat-ref.js";
import { withSessionTurn } from "../../../sessions/session-controller.admission.js";
import { hasNetworkChildResult } from "../../../sessions/session-controller.child-result.js";
import { adoptSessionControllerSource } from "../../../sessions/session-controller.mailbox.js";
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db.js";
import * as stateWorker from "../../../state/openclaw-state-worker-store.js";
import { ensureGatewayOwnerProfile } from "../../../state/user-profiles.js";
import type { EmbeddedAgentRunResult } from "../../embedded-agent-runner/types.js";
import { createTestCheckpoint, createEnteredGate } from "../../entered-gate.test-support.js";
import * as output from "../announce/subagent-announce-output.js";
import * as announceRuntime from "../announce/subagent-announce.runtime.js";
import { withUnreadableReceipt } from "./subagent-announcement.test-support.js";
import {
  bindLateExecCompletion,
  deliverLateExecCompletion,
} from "./subagent-late-exec-completion.js";
import { SESSION_DELIVERY_DEADLINE_MS } from "./subagent-registry-helpers.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "./subagent-registry-persistence.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import { createCanonicalSubagentRunFixture } from "./subagent-registry.persistence.test-support.js";
import { rowToSubagentRunRecord } from "./subagent-registry.store.codec.js";
import type { SubagentRegistryWrite } from "./subagent-registry.store.types.js";
import {
  addSubagentRunForTests,
  activateSubagentRegistry,
  testing,
} from "./subagent-registry.test-helpers.js";

describe("late command completion", () => {
  const fixture = useSubagentPersistenceFixture();
  beforeEach(() => fixture.allocateStateDir());

  const isRegistryWrite = (
    command: Parameters<Parameters<typeof withUnreadableReceipt>[4]>[0],
  ): command is { type: "subagents.persistChanges"; input: SubagentRegistryWrite } =>
    command.type === "subagents.persistChanges";

  function writtenCorrection(command: Parameters<Parameters<typeof withUnreadableReceipt>[4]>[0]) {
    if (!isRegistryWrite(command)) {
      return undefined;
    }
    const row = command.input.values.find((value) => value.run_id === "original-task");
    return row && rowToSubagentRunRecord(row)?.lateExecCompletion;
  }

  const reopen = async (restore = restoreSubagentRunsFromDisk) => {
    await fixture.settle();
    await closeOpenClawStateDatabaseAsync();
    subagentRuns.clear();
    await restore({ runs: subagentRuns });
  };

  function loseReceipt(select: Parameters<typeof withUnreadableReceipt>[4], lost: () => void) {
    const run = stateWorker.runOpenClawStateWorkerOperation;
    return vi
      .spyOn(stateWorker, "runOpenClawStateWorkerOperation")
      .mockImplementation((context, operation, options) =>
        withUnreadableReceipt(run, context, operation, options, select, lost),
      );
  }

  function successfulDispatch() {
    return vi
      .spyOn(announceRuntime, "dispatchGatewayMethodInProcess")
      .mockResolvedValue({ status: "ok", inputProcessingCompleted: true });
  }

  function settledResult(
    runId: string,
    result: EmbeddedAgentRunResult = {
      meta: {
        durationMs: 0,
        terminalReply: { disposition: "visible", text: "Confirmed result" },
      },
    },
    status: "ok" | "failed" = "ok",
  ): AgentTurnExecutionResult {
    return {
      runId,
      outcome: {
        kind: "settled",
        status,
        result,
        resolved: { provider: "test", model: "test" },
        fallback: { exhausted: false, attempts: [] },
        autoCompactionCount: 0,
      },
    };
  }

  async function setup(consumed = true) {
    const person = ensureGatewayOwnerProfile("Synthetic late-result requester");
    const context = createContext();
    context.resolveGatewayContext = () => context;
    const requester = await createOperatorRecoveryFixture({
      stateDir: fixture.stateDir,
      profileId: person.id,
      context,
      config: {},
      scopes: ["operator.admin"],
      device: pairedOperator(),
    });
    await updateSessionEntry(requester.target, () => ({ updatedAt: Date.now() }));
    const run = createCanonicalSubagentRunFixture({
      runId: "original-task",
      generation: 1,
      childAgentId: "main",
      childSessionKey: "agent:main:subagent:late-result",
      childSessionIdentity: { sessionId: "child-session", lifecycleRevision: "child-revision" },
      requesterAgentId: "main",
      requesterSessionKey: requester.target.sessionKey,
      requesterStorePath: resolvePhysicalSessionStorePath(requester.target),
      requesterDisplayKey: "requester",
      requesterOrigin: { channel: "webchat" },
      requesterOperatorSource: expectDefined(
        captureQueuedOperatorRecoverySource(requester.sourceAuthority),
        "durable requester",
      ),
      completionRequesterSessionId: requester.target.sessionId,
      completionRequesterLifecycleRevision: "original-lifecycle",
      completionTarget: "parent",
      watchdogStopped: true,
      cleanup: "keep",
      createdAt: Date.now() - 100,
      endedAt: Date.now(),
      outcome: { status: "error", error: "run stalled" },
      cleanupCompletedAt: Date.now(),
      task: "Retained original assignment ".repeat(20),
      delivery: {
        status: "delivered",
        requesterDelivery: {
          state: consumed ? "consumed" : "waiting",
          runId: "failure-review",
          at: Date.now(),
        },
      },
    });
    const target = {
      agentId: "main",
      storePath: requester.target.storePath,
      sessionKey: run.childSessionKey,
      sessionId: "child-session",
      expectedLifecycleRevision: "child-revision",
    };
    run.execution.transcriptTarget = target;
    const childState = (lastRunId?: string, status?: SessionEntry["status"]) =>
      replaceSessionEntry(chatRef(target), {
        sessionId: "child-session",
        lifecycleRevision: "child-revision",
        updatedAt: Date.now(),
        lastRunId,
        status,
      });
    await childState();
    await addSubagentRunForTests(run);
    const current = () => expectDefined(subagentRuns.get(run.runId), "original assignment");
    const persisted = () =>
      expectDefined(loadSubagentRegistryFromSqlite().get(run.runId), "saved assignment");
    const original = persisted();
    const expectOriginalUnchanged = () => {
      const saved = persisted();
      expect(saved.execution).toEqual(original.execution);
      expect(saved.delivery).toEqual(original.delivery);
      expect(saved.task).toBe(original.task);
    };
    const bind = (continuationRunId: string, sourceRunId = run.runId) =>
      bindLateExecCompletion({
        sourceRunId,
        continuationRunId,
        child: chatRef(target),
        assertCurrent() {},
      });
    const runContinuation = (
      runId: string,
      {
        sourceRunId = run.runId,
        execute = async () => settledResult(runId),
        event,
      }: {
        sourceRunId?: string;
        execute?: () => Promise<AgentTurnExecutionResult>;
        event?: Omit<SessionEventExecution, "execSourceRunId">;
      } = {},
    ) =>
      runAgentTurnWithOutcome(
        {
          commandBody: "Review the completed command.",
          followupRun: createTestFollowupRun({
            agentId: target.agentId,
            sessionId: target.sessionId,
            sessionKey: target.sessionKey,
            internalEventExecution: {
              onStarted() {},
              onTerminal() {},
              ...event,
              execSourceRunId: sourceRunId,
            },
          }),
          sessionKey: target.sessionKey,
          storePath: target.storePath,
          sessionCtx: {},
          opts: {},
          resolvedVerboseLevel: "off",
          blockReplyPipeline: null,
          blockStreamingEnabled: false,
          resolvedBlockStreamingBreak: "message_end",
          applyReplyToMode: (payload) => payload,
          shouldEmitToolResult: () => false,
          shouldEmitToolOutput: () => false,
          pendingToolTasks: new Set(),
          getActiveSessionEntry: () => undefined,
          typingSignals: createTypingSignaler({
            mode: "never",
            typing: createTypingController({}),
          }),
        },
        runId,
        execute,
      );
    const deliver = () => deliverLateExecCompletion(current(), () => context);
    const stop = async () => {
      const respond = await invokeChatAbortHandler({
        handler: (request) =>
          handleChatAbortRequestWithLifecycle(request, { cascadeDescendants: true }),
        context: createChatAbortContext(),
        request: { sessionKey: run.requesterSessionKey, agentId: "main" },
        client: { connId: "requester", connect: { scopes: ["operator.write"] } },
      });
      expect.soft(respond.mock.calls.at(-1)).toMatchObject([true, { aborted: true }]);
    };
    return {
      stop,
      target,
      person,
      context,
      requester,
      run,
      childState,
      current,
      persisted,
      original,
      expectOriginalUnchanged,
      bind,
      runContinuation,
      deliver,
    };
  }

  it("retries a chained private report across restart without losing provenance or changing the failure", async () => {
    const f = await setup();
    const answer = vi
      .spyOn(output, "readSubagentRunFinalAnswerEvidence")
      .mockResolvedValue({ text: "Verified command result", turnTainted: true });
    let consumed = false;
    const messages: unknown[] = [];
    const dispatch = vi
      .spyOn(announceRuntime, "dispatchGatewayMethodInProcess")
      .mockImplementation(async function <T>(
        ...[method, params, options]: Parameters<
          typeof announceRuntime.dispatchGatewayMethodInProcess
        >
      ) {
        expect(method).toBe("agent");
        expect(params).toMatchObject({
          sessionKey: f.run.requesterSessionKey,
          deliver: false,
          channel: "webchat",
          inputProvenance: {
            sourceTool: "subagent_settle",
            sourceSessionKey: f.run.childSessionKey,
          },
        });
        expect(params.to).toBeUndefined();
        expect(options?.privateCompletion).toBe(true);
        expect(readOperatorToolGatewayAuthority()?.operatorRunAuthority?.profileId).toBe(
          f.person.id,
        );
        const input = expectDefined(options?.controllerInput, "owned correction input");
        expect(hasNetworkChildResult(input)).toBe(true);
        messages.push(params);
        adoptSessionControllerSource(input, {
          protocolRunId: String(params.idempotencyKey),
          target: expectDefined(input.target, "requester target"),
          policy: input.policy,
          adapter: {},
        });
        return await withSessionTurn(
          {
            sessionKey: f.run.requesterSessionKey,
            sessionId: f.requester.target.sessionId,
            target: expectDefined(input.target, "requester target"),
            controllerInput: input,
          },
          async (operation) => {
            expect(hasNetworkChildResult(expectDefined(operation, "receiving operation"))).toBe(
              true,
            );
            return {
              status: "ok",
              inputProcessingCompleted: consumed,
              result: { payloads: [] },
            } as T;
          },
        );
      });

    await replaceSessionEntry(chatRef(f.target), {
      sessionId: "replacement-child",
      updatedAt: Date.now(),
    });
    await f.bind("C1");
    expect(f.persisted().lateExecCompletion).toBeUndefined();
    await f.childState();
    await addSubagentRunForTests({
      ...f.current(),
      execution: { status: "running", startedAt: f.current().execution.startedAt },
      endedReason: undefined,
      cleanupCompletedAt: undefined,
    });
    await f.bind("C1");
    expect(f.persisted().lateExecCompletion).toEqual({ runId: "C1" });
    await f.deliver();
    expect(dispatch).not.toHaveBeenCalled();
    await addSubagentRunForTests({
      ...f.original,
      lateExecCompletion: f.current().lateExecCompletion,
    });
    await f.bind("C2", "C1");
    expect(f.persisted().lateExecCompletion?.runId).toBe("C2");
    await reopen();
    await f.runContinuation("C3", {
      sourceRunId: "C1",
      execute: async () => {
        expect(f.persisted().lateExecCompletion?.runId).toBe("C3");
        expect(answer).not.toHaveBeenCalled();
        return settledResult("C3");
      },
    });
    await f.deliver();
    expect(dispatch).toHaveBeenCalledOnce();
    const frozen = f.persisted().lateExecCompletion;
    expect(frozen).toMatchObject({ runId: "C3", turnTainted: true });
    expect(frozen?.pendingMessage).toContain("Verified command result");
    expect(frozen).not.toHaveProperty("previousRunIds");
    await f.bind("other");
    expect(f.persisted().lateExecCompletion).toEqual(frozen);

    await reopen();
    answer.mockClear().mockResolvedValue({ text: "Unrelated clean result" });
    consumed = true;
    let receiptLost = false;
    const receipt = loseReceipt(
      (command) => !receiptLost && writtenCorrection(command)?.settled === true,
      () => {
        receiptLost = true;
      },
    );
    try {
      await f.deliver();
      expect(receiptLost).toBe(true);
      expect(answer).not.toHaveBeenCalled();
      expect(messages[1]).toEqual(messages[0]);
      expect(f.current().lateExecCompletion).toEqual({ runId: "C3", settled: true });
      expect(f.persisted().lateExecCompletion).toEqual(f.current().lateExecCompletion);
      await f.bind("C4");
      await f.deliver();
      expect(dispatch).toHaveBeenCalledTimes(2);
      f.expectOriginalUnchanged();
    } finally {
      receipt.mockRestore();
      if (receiptLost) {
        await restoreSubagentRunsFromDisk({ runs: subagentRuns });
      }
    }
  });

  it.each(["refusal", "Stop"])(
    "keeps a correction through a policy outage and retires it on %s",
    async (end) => {
      const f = await setup();
      vi.spyOn(output, "readSubagentRunFinalAnswerEvidence").mockResolvedValue({
        text: "Late successful result",
        turnTainted: true,
      });
      await f.runContinuation("C1");
      const admission = vi
        .spyOn(recovery, "restoreGatewayQueuedOperatorRecovery")
        .mockRejectedValue(new GatewayOperatorAccessUnavailableError());
      const dispatch = successfulDispatch();
      await f.deliver();
      expect(f.persisted().lateExecCompletion?.pendingMessage).toContain("Late successful result");
      expect(dispatch).not.toHaveBeenCalled();
      if (end === "Stop") {
        await f.stop();
        expect(f.persisted().suppressCompletionDelivery).toBe(true);
      } else {
        admission.mockRejectedValue(new OperatorRefusalError("role-denies"));
      }
      let failedRetirement = false;
      sqliteWorkerOwnerProbe.command(stateWorker, async (command, options, scope) => {
        if (!failedRetirement && writtenCorrection(command)?.settled) {
          failedRetirement = true;
          throw new Error("First correction retirement write unavailable");
        }
        return scope.execute(command, options);
      });
      await f.deliver();
      expect(failedRetirement).toBe(true);
      expect(admission).toHaveBeenCalledTimes(end === "Stop" ? 1 : 2);
      expect(f.persisted().lateExecCompletion?.settled).toBe(true);
      admission.mockRestore();
      await reopen();
      await f.deliver();
      expect(dispatch).not.toHaveBeenCalled();
      f.expectOriginalUnchanged();
    },
  );

  it.each([false, true])(
    "retains a linked terminal success until failure consumption or its existing deadline (expired=%s)",
    async (expired) => {
      const f = await setup(false);
      vi.spyOn(output, "readSubagentRunFinalAnswerEvidence").mockResolvedValue({
        text: "Retained successful C1 result",
        turnTainted: true,
      });
      const dispatch = successfulDispatch();
      await f.runContinuation("C1");
      await f.deliver();
      expect(dispatch).not.toHaveBeenCalled();
      expect(f.persisted().lateExecCompletion).toMatchObject({ runId: "C1", turnTainted: true });
      if (expired) {
        const clock = vi
          .spyOn(Date, "now")
          .mockReturnValue(f.original.execution.endedAt! + SESSION_DELIVERY_DEADLINE_MS);
        try {
          await f.deliver();
          expect(f.persisted().lateExecCompletion).toEqual({ runId: "C1", settled: true });
          expect(dispatch).not.toHaveBeenCalled();
          f.expectOriginalUnchanged();
        } finally {
          clock.mockRestore();
        }
        return;
      }
      await reopen();
      const deliveredFailure = {
        status: "delivered" as const,
        requesterDelivery: { state: "consumed" as const, runId: "failure-review", at: Date.now() },
      };
      await addSubagentRunForTests({ ...f.current(), delivery: deliveredFailure });
      await f.deliver();
      expect(dispatch).toHaveBeenCalledOnce();
      expect(dispatch.mock.calls[0]?.[1]).toMatchObject({
        message: expect.stringContaining("Retained successful C1 result"),
        idempotencyKey: expect.stringContaining(":C1"),
      });
      expect(f.persisted().execution).toEqual(f.original.execution);
      expect(f.persisted().delivery).toEqual(deliveredFailure);
    },
  );

  it.each(["Stop", "successor"])(
    "keeps a failed first link visible to %s before storage recovers",
    async (next) => {
      const f = await setup();
      let offline = true;
      sqliteWorkerOwnerProbe.command(stateWorker, async (command, options, scope) => {
        const correction = writtenCorrection(command);
        if (offline && correction?.runId === "C1" && !correction.settled) {
          throw new Error("First link unavailable");
        }
        return scope.execute(command, options);
      });
      const dispatch = successfulDispatch();
      vi.spyOn(output, "readSubagentRunFinalAnswerEvidence").mockImplementation(async (run) => ({
        text: "Confirmed " + run.runId,
      }));
      try {
        await f.runContinuation("C1", {
          execute: async () => {
            expect(f.persisted().lateExecCompletion).toBeUndefined();
            return next === "Stop"
              ? settledResult("C1")
              : settledResult("C1", {
                  meta: {
                    durationMs: 0,
                    yielded: true,
                    terminalReply: { disposition: "visible", text: "Waiting" },
                  },
                });
          },
        });
        if (next === "Stop") {
          await f.stop();
        } else {
          await f.runContinuation("C2", { sourceRunId: "C1" });
        }
      } finally {
        offline = false;
        await fixture.settle();
      }
      await reopen();
      await f.deliver();
      await f.deliver();
      expect(dispatch.mock.calls.map(([, params]) => params.message)).toEqual(
        next === "Stop" ? [] : [expect.stringContaining("Confirmed C2")],
      );
      expect(f.persisted().lateExecCompletion?.settled).toBe(true);
    },
  );

  it.for([
    "retry",
    "unknown",
    "stop",
    "deadline",
    "link-retry",
    "link-unknown",
    "link-unknown-deadline",
  ] as const)(
    "finishes the child while the registry recovers its correction (%s)",
    async (mode, { signal }) => {
      const f = await setup();
      const expiresDuringReadback = mode === "link-unknown-deadline";
      const linking = mode === "link-retry" || mode === "link-unknown" || expiresDuringReadback;
      const unknown = mode === "unknown" || mode === "link-unknown" || expiresDuringReadback;
      let readbackUnavailable = expiresDuringReadback;
      const { target, original } = f;
      const fullReport = "Detailed tainted execution result. ".repeat(200).trim();
      const reached = createTestCheckpoint();
      const retryingGate = createEnteredGate();
      const writes: NonNullable<ReturnType<typeof writtenCorrection>>[] = [];
      let injected = false;
      const select: Parameters<typeof withUnreadableReceipt>[4] = (command) => {
        const correction = writtenCorrection(command);
        if (
          correction?.runId !== "C1" ||
          correction.settled ||
          Boolean(correction.pendingMessage) === linking
        ) {
          return false;
        }
        writes.push(correction);
        return true;
      };
      const persistence = await import("./subagent-registry-persistence.js");
      const restore = persistence.restoreSubagentRunsFromDisk;
      const restoreUncertain = persistence.restoreUncertainSubagentWrites;
      if (unknown) {
        loseReceipt(
          (command) => {
            if (!select(command) || injected) {
              return false;
            }
            injected = true;
            return true;
          },
          () => reached.resolve(),
        );
        const waitForReadback = async () => {
          await retryingGate.hold();
          if (readbackUnavailable) {
            throw new Error("Registry readback unavailable across the correction deadline");
          }
        };
        vi.spyOn(persistence, "restoreSubagentRunsFromDisk").mockImplementation(async (params) => {
          await waitForReadback();
          return restore(params);
        });
        vi.spyOn(persistence, "restoreUncertainSubagentWrites").mockImplementation(
          (runs, runReadback) =>
            restoreUncertain(runs, async (readback) => {
              const gatedReadback = async () => {
                await waitForReadback();
                return readback();
              };
              return runReadback ? runReadback(gatedReadback) : gatedReadback();
            }),
        );
      } else {
        sqliteWorkerOwnerProbe.command(stateWorker, async (command, options, scope) => {
          if (select(command)) {
            if (!injected) {
              injected = true;
              reached.resolve();
              throw new Error("First correction write unavailable");
            }
            await retryingGate.hold();
          }
          return scope.execute(command, options);
        });
      }
      const event = {
        assertCurrent() {
          if (event.onTerminal.mock.calls.length) {
            throw new Error("The child turn has already ended");
          }
        },
        onStarted: vi.fn(),
        onTerminal: vi.fn(),
        onFailed: vi.fn(),
      };
      const result = settledResult("C1", {
        payloads: [{ text: fullReport }],
        meta: {
          durationMs: 0,
          terminalReply: { disposition: "visible", text: "Short snapshot" },
        },
      });
      const execute = vi.fn(async () => {
        await appendTranscriptMessage(target, {
          message: {
            role: "assistant",
            content: fullReport,
            stopReason: "stop",
            timestamp: Date.now(),
            __openclaw: { runId: "C1", turnTainted: true },
          },
        });
        return result;
      });
      const running = f.runContinuation("C1", { event, execute });
      void running.catch(() => {});
      let restoreClock: (() => void) | undefined;
      try {
        await reached.waitBefore(running, "capture never started", signal);
        if (mode === "stop") {
          await f.stop();
        } else if (mode !== "deadline") {
          await withinTest(retryingGate.entered, signal);
          expect(linking ? execute : event.onTerminal).toHaveBeenCalledOnce();
        }
        if (mode === "deadline" || expiresDuringReadback) {
          const clock = vi
            .spyOn(Date, "now")
            .mockReturnValue(original.execution.endedAt! + SESSION_DELIVERY_DEADLINE_MS);
          restoreClock = () => clock.mockRestore();
        }
        await expect(withinTest(running, signal)).resolves.toBe(result);
        expect(execute).toHaveBeenCalledOnce();
        expect(event.onFailed).not.toHaveBeenCalled();
        expect(event.onTerminal).toHaveBeenCalledWith(
          "C1",
          "completed",
          expect.objectContaining({
            payloads: [{ text: fullReport }],
          }),
        );
        retryingGate.release();
        await fixture.settle();
        if (mode === "deadline") {
          await f.deliver();
        }
        if (expiresDuringReadback) {
          await expect(
            persistence.mutateSubagentRuns([f.run.runId], () => ({ value: "fenced" })),
          ).rejects.toMatchObject({ outcome: "committed" });
          readbackUnavailable = false;
          await testing.sweepOnceForTests();
          await fixture.settle();
          const dispatch = successfulDispatch();
          await f.deliver();
          expect(f.persisted().lateExecCompletion).toEqual({ runId: "C1", settled: true });
          expect(dispatch).not.toHaveBeenCalled();
          expect(writes).toHaveLength(1);
          await expect(
            persistence.mutateSubagentRuns([f.run.runId], () => ({ value: "reconciled" })),
          ).resolves.toBe("reconciled");
        } else if (mode === "stop" || mode === "deadline") {
          expect(f.persisted().lateExecCompletion).toEqual({ runId: "C1", settled: true });
          expect(writes).toHaveLength(1);
        } else {
          expect(writes).toHaveLength(unknown ? 1 : 2);
          if (!unknown) {
            expect(writes[1]).toEqual(writes[0]);
          }
          const frozen = f.persisted().lateExecCompletion;
          expect(frozen).toMatchObject({
            runId: "C1",
            pendingMessage: expect.stringContaining(fullReport),
            turnTainted: true,
          });
          await reopen(restore);
          expect(f.persisted().lateExecCompletion).toEqual(frozen);
          const dispatch = successfulDispatch();
          await f.deliver();
          await f.deliver();
          expect(dispatch.mock.calls.map(([, params]) => params.message)).toEqual([
            frozen?.pendingMessage,
          ]);
          expect(dispatch.mock.calls[0]?.[1].idempotencyKey).toContain(":C1");
        }
        f.expectOriginalUnchanged();
      } finally {
        readbackUnavailable = false;
        retryingGate.release();
        await Promise.allSettled([running]);
        await fixture.settle();
        restoreClock?.();
        if (unknown) {
          await restore({ runs: subagentRuns });
        }
      }
    },
  );

  it.each(["yielded", "continuationPending"] as const)(
    "does not promote a marked attempt rejected by the execution owner (%s)",
    async (pending) => {
      const f = await setup();
      const { target } = f;
      const append = async (runId: string, text: string) => {
        await appendTranscriptMessage(target, {
          message: {
            role: "assistant",
            content: text,
            stopReason: "stop",
            timestamp: Date.now(),
            __openclaw: { runId, runTerminal: true, turnTainted: true },
          },
        });
      };
      const sweep = async () => {
        await testing.sweepOnceForTests();
        await fixture.settle();
      };
      const dispatch = successfulDispatch();
      await f.runContinuation("C1", {
        execute: async () => {
          await append("C1", "Checkpoint: more work remains.");
          await expect(
            output.readSubagentRunFinalAnswerEvidence({ ...f.current(), runId: "C1" }),
          ).resolves.toMatchObject({ text: "Checkpoint: more work remains.", turnTainted: true });
          return settledResult("C1", {
            meta: {
              durationMs: 0,
              [pending]: true,
              terminalReply: { disposition: "visible", text: "Checkpoint: more work remains." },
            },
          });
        },
      });
      expect(f.persisted().lateExecCompletion).toEqual({ runId: "C1" });
      await activateSubagentRegistry(() => f.context);
      await sweep();
      const beforeRestart = f.persisted().lateExecCompletion;
      await reopen();
      await sweep();
      expect(dispatch.mock.calls.map(([, params]) => params.message)).toEqual([]);
      expect([beforeRestart, f.persisted().lateExecCompletion]).toEqual([
        { runId: "C1" },
        { runId: "C1" },
      ]);

      await f.runContinuation("C2", {
        sourceRunId: "C1",
        execute: async () => {
          await append("C2", "Confirmed complete result.");
          return settledResult("C2");
        },
      });
      await fixture.settle();
      await sweep();
      await reopen();
      await sweep();
      expect(dispatch.mock.calls.map(([, params]) => params.message)).toEqual([
        expect.stringContaining("Confirmed complete result."),
      ]);
      expect(JSON.stringify(dispatch.mock.calls)).not.toContain("Checkpoint: more work remains.");
      expect(f.persisted().lateExecCompletion).toEqual({ runId: "C2", settled: true });
      f.expectOriginalUnchanged();
    },
  );

  it("does not borrow an unrelated latest answer or continue a superseded assignment", async () => {
    const f = await setup();
    const answer = vi
      .spyOn(output, "readSubagentRunFinalAnswerEvidence")
      .mockResolvedValue({ text: "Nonterminal C1 progress" });
    const dispatch = vi.spyOn(announceRuntime, "dispatchGatewayMethodInProcess");
    await f.runContinuation("C1", {
      execute: async () => settledResult("C1", undefined, "failed"),
    });
    expect(f.persisted().lateExecCompletion?.pendingMessage).toBeUndefined();
    await f.childState("unrelated-latest-run", "done");
    await f.deliver();
    expect(f.persisted().lateExecCompletion).toEqual({ runId: "C1" });
    expect(dispatch).not.toHaveBeenCalled();
    answer.mockClear();
    await f.bind("unrelated-success", "unrelated-latest-run");
    expect(f.persisted().lateExecCompletion?.runId).toBe("C1");

    const other = {
      ...f.run,
      runId: "new-assignment",
      taskRunId: "new-assignment",
      generation: 2,
      task: "An unrelated assignment",
      watchdogStopped: undefined,
      execution: { ...f.run.execution, outcome: { status: "ok" as const } },
    };
    await addSubagentRunForTests(other);
    const otherBefore = loadSubagentRegistryFromSqlite().get(other.runId);
    await f.bind("late-original-command");
    expect(f.persisted().lateExecCompletion?.runId).toBe("C1");
    await f.deliver();
    expect(answer).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(loadSubagentRegistryFromSqlite().get(other.runId)).toEqual(otherBefore);
    f.expectOriginalUnchanged();
  });
});
