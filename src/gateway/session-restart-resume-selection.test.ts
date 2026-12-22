import { expect, it, vi } from "vitest";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../cron/scheduled-occurrence.test-support.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { markReplyOperationUserReplyAccepted } from "../sessions/reply-operation-accepted-reply.js";
import { attachSessionControllerInputOperation } from "../sessions/session-controller.mailbox-claim.js";
import {
  bindSessionControllerSource,
  releaseSessionControllerClaim,
  reserveSessionControllerSource,
} from "../sessions/session-controller.mailbox.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { captureSessionTarget } from "../sessions/session-controller.target.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import * as restartSelection from "./session-restart-resume-selection.js";
import { persistRunningSessionsForRestart } from "./session-restart-resume.js";

it("preserves accepted user work while an automation backend is detached between attempts", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:steered-cron",
      sessionId: "steered-cron",
    };
    replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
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
    const runId = "steered-cron-attempt";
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
      expect(loadExactSessionEntry(scope)?.entry.resumeAfterRestart).toBeDefined();
    } finally {
      operation.complete();
      releaseSessionControllerClaim(input.claim!);
      await input.claim!.settlement.promise;
      releaseAgentRunContext(runId, claim);
    }
  }));

it("does not mark a run that finishes after restart selection", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionKey: "agent:main:finishing-helper",
      sessionId: "finishing-helper",
    };
    const runId = "finishing-helper-run";
    const startedAt = Date.now();
    replaceSessionEntrySync(target, {
      sessionId: target.sessionId,
      updatedAt: startedAt,
      startedAt,
      lifecycleRunId: runId,
      activeWriterRunId: runId,
    });
    const claim = claimAgentRunContext(runId, target, { trackOwner: true, ownsContext: true });
    const select = restartSelection.selectRestartSessions;
    using _ = vi
      .spyOn(restartSelection, "selectRestartSessions")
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
        return selected;
      });
    try {
      markGatewayRestartDraining();
      await persistRunningSessionsForRestart({ cfg: {} });
      const entry = loadExactSessionEntry(target)?.entry;
      expect(entry).toMatchObject({ status: "done", lastRunId: runId });
      expect(entry?.resumeAfterRestart).toBeUndefined();
    } finally {
      releaseAgentRunContext(runId, claim);
      resetGatewayWorkAdmission();
    }
  }));
