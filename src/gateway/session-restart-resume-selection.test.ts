import { expect, it, vi } from "vitest";
import {
  attachActiveEmbeddedRun,
  detachActiveEmbeddedRun,
} from "../agents/embedded-agent-runner/runs.js";
import { createEmbeddedRunHandle } from "../agents/embedded-agent-runner/runs.test-support.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../cron/scheduled-occurrence.test-support.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import {
  claimAgentRunContext,
  clearAgentRunContext,
  releaseAgentRunContext,
} from "../infra/agent-run-registry.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { markReplyOperationUserReplyAccepted } from "../sessions/reply-operation-accepted-reply.js";
import { moveSessionOperationToBackground } from "../sessions/session-controller.background.js";
import { attachSessionControllerInputOperation } from "../sessions/session-controller.mailbox-claim.js";
import {
  bindSessionControllerSource,
  releaseSessionControllerClaim,
  reserveSessionControllerSource,
} from "../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { captureSessionTarget } from "../sessions/session-controller.target.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { pairedOperator, recoveryFixture } from "./operator-run-recovery.test-support.js";
import {
  registerActiveRpcSourceForTest,
  registerRpcSourceForTest,
} from "./server-methods/rpc-source-fixtures.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import * as restartSelection from "./session-restart-resume-selection.js";
import { persistRunningSessionsForRestart } from "./session-restart-resume.js";

const helperRunId = "finishing-helper-run";
it.for([
  { name: "finished", update: undefined, marked: false },
  { name: "same writer", update: { activeWriterRunId: helperRunId }, marked: false },
  { name: "new writer", update: { activeWriterRunId: "new-writer" }, marked: true },
  { name: "other run", update: { lastRunId: "other-run" }, marked: true },
  { name: "active lifecycle", update: { lifecycleRunId: "new-run" }, marked: true },
])("saves restart state after helper completion ($name)", ({ update, marked }) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionKey: "agent:main:subagent:finishing-helper",
      sessionId: "finishing-helper",
    };
    const runId = helperRunId;
    const startedAt = Date.now();
    replaceSessionEntrySync(target, {
      sessionId: target.sessionId,
      updatedAt: startedAt,
      startedAt,
      lifecycleRunId: runId,
      activeWriterRunId: runId,
    });
    subagentRuns.set(
      runId,
      createSubagentRunRecord({
        runId,
        childSessionKey: target.sessionKey,
        childAgentId: target.agentId,
        childSessionIdentity: { sessionId: target.sessionId },
      }),
    );
    const claim = claimAgentRunContext(runId, target, { trackOwner: true, ownsContext: true });
    const select = restartSelection.selectLiveRestartResumeSessions;
    using _ = vi
      .spyOn(restartSelection, "selectLiveRestartResumeSessions")
      .mockImplementationOnce(async (...args) => {
        const selected = await select(...args);
        await persistGatewaySessionLifecycleEvent({
          sessionKey: target.sessionKey,
          agentId: target.agentId,
          event: {
            runId,
            sessionId: target.sessionId,
            lifecycleGeneration: getAgentEventLifecycleGeneration(),
            ts: startedAt + 1,
            data: { phase: "end", startedAt, endedAt: startedAt + 1, stopReason: "stop" },
          },
        });
        if (update) {
          replaceSessionEntrySync(target, { ...loadExactSessionEntry(target)!.entry, ...update });
        }
        return selected;
      });
    try {
      markGatewayRestartDraining();
      await persistRunningSessionsForRestart({ cfg: {} });
      const entry = loadExactSessionEntry(target)?.entry;
      expect(entry).toMatchObject({ status: "done", lastRunId: runId, ...update });
      expect(entry?.resumeAfterRestart).toEqual(marked ? expect.any(Object) : undefined);
    } finally {
      releaseAgentRunContext(runId, claim);
      subagentRuns.delete(runId);
      resetGatewayWorkAdmission();
    }
  }),
);

it.for([
  { name: "not started", startedAt: undefined, killed: false, marked: true },
  { name: "started", startedAt: 1, killed: false, marked: false },
  { name: "stopped", startedAt: undefined, killed: true, marked: false },
])("saves an accepted subagent that nothing owns yet ($name)", ({ startedAt, killed, marked }) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionKey: "agent:main:subagent:accepted-helper",
      sessionId: "accepted-helper",
    };
    const runId = "accepted-helper-run";
    replaceSessionEntrySync(target, { sessionId: target.sessionId, updatedAt: 1 });
    subagentRuns.set(
      runId,
      createSubagentRunRecord({
        runId,
        childSessionKey: target.sessionKey,
        childAgentId: target.agentId,
        childSessionIdentity: { sessionId: target.sessionId },
        ...(killed ? { killIntent: { requestedAt: 1, reason: "killed" } } : {}),
      }),
    );
    claimAgentRunContext(runId, { ...target, lifecycleStartedAt: startedAt });
    try {
      await persistRunningSessionsForRestart({ cfg: {} });
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual(
        marked ? expect.any(Object) : undefined,
      );
    } finally {
      clearAgentRunContext(runId);
      subagentRuns.delete(runId);
    }
  }),
);

it("preserves accepted user work while an automation backend is detached between attempts", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:steered-cron",
      sessionId: "steered-cron",
    };
    const runId = "steered-cron-attempt";
    replaceSessionEntrySync(scope, {
      sessionId: scope.sessionId,
      lifecycleRunId: runId,
      updatedAt: 1,
    });
    const target = captureSessionTarget({
      ...scope,
      incarnation: scope.sessionId,
      storeScope: resolveSessionStorePathCore(undefined, { agentId: scope.agentId }),
    });
    const operation = createReplyOperation({ ...scope, target, resetTriggered: false });
    const source = createQueueTestRun(
      { prompt: "Scheduled work" },
      {
        ...scope,
        scheduledAutomation: { ...TEST_SCHEDULED_TURN, job: makeCronJob({}) },
      },
    );
    const input = reserveSessionControllerSource(scope.sessionKey, {
      target,
      policy: { mode: "followup" },
    });
    bindSessionControllerSource(input, source);
    attachSessionControllerInputOperation(source, operation);
    const claim = claimAgentRunContext(
      runId,
      {
        ...scope,
        cronRunsByJobId: new Map([
          [source.run.scheduledAutomation!.job.id, { nextCheckEnabled: false }],
        ]),
      },
      { trackOwner: true, ownsContext: true },
    );
    const backend = { kind: "embedded" as const, runId, cancel() {} };
    try {
      operation.attachBackend(backend);
      markReplyOperationUserReplyAccepted(operation, "required");
      operation.detachBackend(backend);
      await persistRunningSessionsForRestart({ cfg: {} });
      expect(loadExactSessionEntry(scope)?.entry.resumeAfterRestart?.sourceRunId).toBe(runId);
    } finally {
      operation.complete();
      releaseSessionControllerClaim(input.claim!);
      await input.claim!.settlement.promise;
      releaseAgentRunContext(runId, claim);
    }
  }));

it("retains the foreground requester across a background run and a late restart terminal", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    setRuntimeConfigSnapshot({});
    const original = await recoveryFixture(
      stateDir,
      ensureProfileForEmail("original@example.test").id,
      { device: pairedOperator() },
    );
    const requester = await recoveryFixture(
      stateDir,
      ensureProfileForEmail("restart@example.test").id,
      {
        device: pairedOperator(),
        sourceIngress: "internal",
      },
    );
    const { target: scope } = requester;
    const runId = "committed-chat-input";
    const startedAt = Date.now();
    replaceSessionEntrySync(scope, {
      ...requester.entry,
      updatedAt: startedAt,
      startedAt,
      activeWriterRunId: runId,
      lifecycleRunId: runId,
    });
    const target = captureSessionTarget({
      ...scope,
      incarnation: scope.sessionId,
      storeScope: scope.storePath,
    });
    const prior = await registerActiveRpcSourceForTest(
      "original-chat",
      { kind: "chat-send", admittedOperatorAuthority: original.sourceAuthority },
      { ...scope, storeScope: scope.storePath },
    );
    const backendId = "original-backend";
    const handle = {
      ...createEmbeddedRunHandle({ runId: backendId }),
      moveToBackground: () => true,
    };
    const moved = prior.input.claim!.operation!;
    attachActiveEmbeddedRun(
      scope.sessionId,
      handle,
      scope.sessionKey,
      undefined,
      scope.agentId,
      moved,
    );
    expect(moveSessionOperationToBackground(moved, "original-chat", "Inventory")).toBe(true);
    const owner = claimAgentRunContext(backendId, scope, { trackOwner: true, ownsContext: true });
    const operation = createReplyOperation({ ...scope, target, resetTriggered: false });
    const registration = registerRpcSourceForTest({ ...scope, runId, storeScope: scope.storePath });
    const { input, adapter } = registration.entry;
    adapter.kind = "chat-send";
    adapter.admittedOperatorAuthority = requester.sourceAuthority;
    const source = createQueueTestRun(
      { prompt: "Continue.", operatorAuthority: requester.sourceAuthority },
      scope,
    );
    bindSessionControllerSource(input, source);
    attachSessionControllerInputOperation(source, operation);
    const claim = input.claim!;

    try {
      markGatewayRestartDraining();
      await persistRunningSessionsForRestart({ cfg: {} });
      expect(loadExactSessionEntry(scope)?.entry.resumeAfterRestart).toMatchObject({
        sourceRunId: runId,
        operatorSource: { kind: "gateway", snapshot: requester.snapshot },
      });
      operation.complete();
      releaseSessionControllerClaim(claim);
      await claim.settlement.promise;

      await persistGatewaySessionLifecycleEvent({
        sessionKey: scope.sessionKey,
        agentId: scope.agentId,
        event: {
          runId,
          sessionId: scope.sessionId,
          lifecycleGeneration: getAgentEventLifecycleGeneration(),
          ts: startedAt + 1,
          data: {
            phase: "end",
            startedAt,
            endedAt: startedAt + 1,
            aborted: true,
            stopReason: "restart",
          },
        },
      });

      expect(loadExactSessionEntry(scope)?.entry.resumeAfterRestart).toMatchObject({
        sourceRunId: runId,
        operatorSource: { kind: "gateway", snapshot: requester.snapshot },
      });
    } finally {
      operation.complete();
      releaseSessionControllerClaim(claim);
      await claim.settlement.promise;
      registration.cleanup();
      detachActiveEmbeddedRun(scope.sessionId, handle);
      prior.release();
      releaseAgentRunContext(backendId, owner);
      resetGatewayWorkAdmission();
    }
  }));
