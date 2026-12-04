import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { createTestFollowupRun } from "../auto-reply/reply/agent-runner.test-fixtures.js";
import { createReplyActorFixture } from "../auto-reply/reply/reply-actor.test-support.js";
import { createReplyInputAdmission } from "../auto-reply/reply/reply-input-admission.js";
import { prepareSessionEventInput } from "../auto-reply/reply/session-event-context.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadExactSessionEntry } from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.sqlite-transcript-write.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { preparePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import { hasCommittedReplyOperationOutcome } from "../sessions/session-controller.state.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { decideChannelOwnerPrincipal } from "./operator-admission.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { createRestartResumeSummary } from "./session-restart-resume-log.js";
import { selectLiveRestartResumeSessions } from "./session-restart-resume-selection.js";
import {
  persistRunningSessionsForRestart,
  resumeMarkedSessions,
} from "./session-restart-resume.js";
import { startSystemChannelRun } from "./session-restart-resume.test-support.js";

it.for([
  "message",
  "retired-message",
  "nested-message",
  "nested-retired-message",
  "nested-lost",
  "lost",
  "stale-requester",
  "current-completed",
  "retired-completed",
  "retired-with-stale-wake",
  "retired-with-stale-own-wait",
  "announce-yielded-again",
  "stopped",
  "interrupted",
  "system-interrupted",
] as const)("recovers a parked dashboard root from its recorded wake source (%s)", (source) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = {
      agents: { entries: { main: {} } },
      commands: { ownerAllowFrom: ["discord:111", "discord:222"] },
    };
    setRuntimeConfigSnapshot(cfg);
    const principal = expectDefined(
      decideChannelOwnerPrincipal(cfg, {
        channelId: "discord",
        accountId: "default",
        senderId: "111",
      }),
      "parked requester",
    );
    const operatorSource = expectDefined(
      captureQueuedOperatorRecoverySource(
        captureChannelOperatorRunAuthority({ ...principal, getRuntimeConfig: () => cfg }),
      ),
      "parked requester source",
    );
    const withStale =
      source === "retired-with-stale-wake" || source === "retired-with-stale-own-wait";
    const target = {
      agentId: "main",
      sessionKey: "agent:main:dashboard:parked-root",
      sessionId: "parked-root",
    };
    const runId =
      source === "announce-yielded-again"
        ? `announce:requester-settle:main:${target.sessionKey}:previous-child-run`
        : source === "message"
          ? `announce:requester-settle:main:${target.sessionKey}:parked-child-run`
          : "parked-root-run";
    const lifecycleRevision = "parked-root-revision";
    const systemRequester = source === "system-interrupted";
    replaceSessionEntrySync(target, {
      sessionId: target.sessionId,
      lifecycleRevision,
      activeWriterRunId: runId,
      updatedAt: 100,
    });
    if (source === "message") {
      await appendTranscriptMessage(target, {
        message: {
          role: "user",
          content: "Captured child result",
          timestamp: 90,
          idempotencyKey: `${runId}:user`,
          provenance: { kind: "inter_session", sourceTool: "subagent_settle" },
        },
      });
    }
    if (systemRequester) {
      await startSystemChannelRun({ cfg, target, runId, startedAt: 100 });
    } else {
      await persistGatewaySessionLifecycleEvent({
        sessionKey: target.sessionKey,
        event: {
          runId,
          sessionId: target.sessionId,
          ts: 100,
          data: { phase: "start", startedAt: 100 },
        },
      });
    }
    await persistGatewaySessionLifecycleEvent({
      sessionKey: target.sessionKey,
      event: {
        runId,
        sessionId: target.sessionId,
        ts: 120,
        data: {
          phase: "end",
          yielded: true,
          livenessState: "paused",
          stopReason: "end_turn",
        },
      },
    });
    const childRunId = "parked-child-run";
    const childSessionKey = "agent:main:dashboard:parked-child";
    const childSessionId = "parked-child";
    const childRevision = "parked-child-revision";
    const recovery = [
      "retired-completed",
      "retired-with-stale-wake",
      "retired-with-stale-own-wait",
      "announce-yielded-again",
      "retired-message",
      "nested-retired-message",
      "stopped",
      "lost",
      "interrupted",
      "system-interrupted",
    ].includes(source);
    const completed =
      source === "current-completed" ||
      source === "retired-completed" ||
      source === "announce-yielded-again" ||
      withStale;
    const child = createSubagentRunRecord({
      runId: childRunId,
      childSessionKey,
      childAgentId: "main",
      childSessionIdentity: { sessionId: childSessionId, lifecycleRevision: childRevision },
      requesterSessionKey: target.sessionKey,
      requesterAgentId: target.agentId,
      requesterOperatorSource: systemRequester ? undefined : operatorSource,
      completionRequesterSessionId: target.sessionId,
      completionRequesterLifecycleRevision: lifecycleRevision,
      expectsCompletionMessage: true,
      endedAt: source === "interrupted" || systemRequester ? undefined : 110,
      outcome: completed ? { status: "ok" } : undefined,
      endedReason:
        source === "stopped" ? "subagent-killed" : completed ? "subagent-complete" : undefined,
      pauseReason:
        completed || source === "stopped" || source === "interrupted" || systemRequester
          ? undefined
          : "sessions_yield",
      waitForMessage: ["message", "retired-message", "stale-requester"].includes(source)
        ? true
        : undefined,
      requesterSettleWake: {
        status: "pending",
        attemptCount: 0,
        requesterYieldBatch: true,
        requesterRunId: source === "stale-requester" ? "older-root-run" : runId,
        batchRunIds: [childRunId],
      },
    });
    subagentRuns.set(childRunId, child);
    if (
      source === "retired-completed" ||
      source === "retired-message" ||
      source === "announce-yielded-again" ||
      withStale
    ) {
      subagentRuns.retireCompletionAuthority(child);
    }
    const staleRunId = "parked-previous-turn-run";
    if (withStale) {
      const stalePrincipal = expectDefined(
        decideChannelOwnerPrincipal(cfg, {
          channelId: "discord",
          accountId: "default",
          senderId: "222",
        }),
        "previous requester",
      );
      const staleSource = expectDefined(
        captureQueuedOperatorRecoverySource(
          captureChannelOperatorRunAuthority({ ...stalePrincipal, getRuntimeConfig: () => cfg }),
        ),
        "previous requester source",
      );
      const ownWait = source === "retired-with-stale-own-wait";
      subagentRuns.set(
        staleRunId,
        createSubagentRunRecord({
          runId: staleRunId,
          childSessionKey: ownWait ? target.sessionKey : "agent:main:dashboard:previous-child",
          childAgentId: target.agentId,
          childSessionIdentity: {
            sessionId: ownWait ? target.sessionId : "previous-child",
            lifecycleRevision: ownWait ? lifecycleRevision : "previous-child-revision",
          },
          requesterSessionKey: ownWait
            ? "agent:main:dashboard:previous-requester"
            : target.sessionKey,
          requesterAgentId: target.agentId,
          requesterOperatorSource: staleSource,
          ...(ownWait
            ? {}
            : {
                completionRequesterSessionId: target.sessionId,
                completionRequesterLifecycleRevision: lifecycleRevision,
              }),
          expectsCompletionMessage: !ownWait,
          endedAt: 90,
          ...(ownWait
            ? { pauseReason: "sessions_yield" as const, waitForMessage: true }
            : {
                outcome: { status: "ok" as const },
                endedReason: "subagent-complete" as const,
                requesterSettleWake: {
                  status: "pending" as const,
                  attemptCount: 0,
                  requesterYieldBatch: true,
                  requesterRunId: "older-root-run",
                  batchRunIds: [staleRunId],
                },
              }),
        }),
      );
    }
    const grandchildRunId = "parked-grandchild-run";
    if (source === "nested-message" || source === "nested-retired-message") {
      subagentRuns.set(
        grandchildRunId,
        createSubagentRunRecord({
          runId: grandchildRunId,
          childSessionKey: "agent:main:dashboard:parked-grandchild",
          childAgentId: "main",
          requesterSessionKey: childSessionKey,
          requesterAgentId: "main",
          requesterOperatorSource: operatorSource,
          completionRequesterSessionId: childSessionId,
          completionRequesterLifecycleRevision: childRevision,
          expectsCompletionMessage: true,
          endedAt: 105,
          pauseReason: "sessions_yield",
          waitForMessage: true,
          requesterSettleWake: {
            status: "pending",
            attemptCount: 0,
            requesterYieldBatch: true,
            requesterRunId: childRunId,
            batchRunIds: [grandchildRunId],
          },
        }),
      );
      if (source === "nested-retired-message") {
        subagentRuns.retireCompletionAuthority(subagentRuns.get(grandchildRunId)!);
      }
    }
    const resumedSources: Array<QueuedOperatorRecoverySource | undefined> = [];
    const resume = vi
      .spyOn(sessionEvents, "enqueueSessionEventForHost")
      .mockImplementation((text, options) => {
        resumedSources.push(
          captureQueuedOperatorRecoverySource(
            prepareSessionEventInput(text, options).operatorAuthority,
          ),
        );
        return {
          accepted: Promise.resolve({ ok: true }),
          id: "restart-input",
          settled: Promise.resolve({
            status: "completed",
            executionStarted: true,
            delivered: false,
          }),
          cancel: () => false,
        };
      });
    try {
      await persistRunningSessionsForRestart({ cfg });
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual({
        ...(systemRequester ? { sourceRunId: runId } : {}),
        operatorSource: systemRequester
          ? null
          : source === "stale-requester"
            ? { kind: "unavailable", reason: "no-source" }
            : operatorSource,
      });
      if (source === "lost") {
        subagentRuns.delete(childRunId);
      }
      for (let boot = 0; boot < 2; boot++) {
        const warn = vi.fn();
        await resumeMarkedSessions({
          context: createContext([], () => cfg),
          signal: new AbortController().signal,
          log: { warn },
        });
        const parked = warn.mock.calls.filter(([message]) => message.includes("(yield-waiting)"));
        expect(parked).toEqual(
          [
            "message",
            "nested-message",
            "nested-lost",
            "stale-requester",
            "current-completed",
          ].includes(source)
            ? [[expect.stringContaining(target.sessionKey)]]
            : [],
        );
        const restored = (await readSessionEntryReadOnlyInWorker(target))!;
        expect(restored.resumeAfterRestart).toBeUndefined();
        expect(restored.activeWriterRunId).toBe(runId);
        if (recovery) {
          expect(restored.lifecycleRunId).toBeUndefined();
          expect(restored.status).toBe("killed");
        } else {
          expect(restored.lifecycleRunId).toBe(runId);
          expect(restored.status).toBeUndefined();
          expect(restored.endedAt).toBe(120);
        }
        expect(restored.lastRunError).toBeUndefined();
      }
      expect(resume).toHaveBeenCalledTimes(recovery ? 1 : 0);
      if (withStale || source === "announce-yielded-again") {
        expect(resumedSources).toEqual([operatorSource]);
      }
      if (systemRequester) {
        expect(resumedSources).toEqual([undefined]);
      }
      if (recovery) {
        expect(resume.mock.calls[0]?.[1]).toMatchObject({
          sessionKey: target.sessionKey,
          source: "restart",
        });
      }
    } finally {
      resume.mockRestore();
      subagentRuns.delete(childRunId);
      subagentRuns.delete(grandchildRunId);
      subagentRuns.delete(staleRunId);
    }
  }),
);

it("keeps a yielded accepted input separate from an unstarted backend identity", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = {
      agents: { entries: { main: {} } },
      commands: { ownerAllowFrom: ["discord:111"] },
    };
    setRuntimeConfigSnapshot(cfg);
    const target = {
      agentId: "main",
      sessionKey: "agent:main:dashboard:accepted-yield",
      sessionId: "accepted-yield",
    };
    const storePath = await preparePhysicalSessionStorePath(target, cfg);
    const runId = "accepted-yield-run";
    const childRunId = "accepted-yield-child-run";
    const child = {
      agentId: "main",
      sessionKey: "agent:main:subagent:accepted-yield-child",
      sessionId: "accepted-yield-child",
    };
    replaceSessionEntrySync(target, {
      sessionId: target.sessionId,
      lifecycleRevision: "accepted-yield-revision",
      updatedAt: 1,
    });
    replaceSessionEntrySync(child, {
      sessionId: child.sessionId,
      updatedAt: 1,
      createdVia: "spawn",
      spawnedBy: target.sessionKey,
    });
    const principal = expectDefined(
      decideChannelOwnerPrincipal(cfg, {
        channelId: "discord",
        accountId: "default",
        senderId: "111",
      }),
      "accepted input requester",
    );
    const authority = captureChannelOperatorRunAuthority({
      ...principal,
      getRuntimeConfig: () => cfg,
    });
    const operatorSource = expectDefined(
      captureQueuedOperatorRecoverySource(authority),
      "accepted input source",
    );
    await using actor = createReplyActorFixture({
      ...target,
      storePath,
      getSessionId: () => target.sessionId,
    });
    const { operation } = await actor.bind();
    const claim = claimAgentRunContext(runId, target, { trackOwner: true, ownsContext: true });
    const childClaim = claimAgentRunContext(childRunId, child, {
      trackOwner: true,
      ownsContext: true,
    });
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: "Preserve the accepted requester", idempotencyKey: `${runId}:user` },
      target: {
        ...target,
        storePath,
        sessionEntry: expectDefined(loadExactSessionEntry(target), "accepted target").entry,
        config: cfg,
      },
    });
    try {
      await operation.bindToolAuthoritySnapshotAsync({
        personalToolOwner: { operatorAuthority: authority },
        fingerprint: () => "accepted-yield-policy",
        fingerprintAsync: async () => "accepted-yield-policy",
        project: () => "accepted-yield-policy",
        projectAsync: async () => "accepted-yield-policy",
      });
      operation.attachBackend({ kind: "embedded", runId, cancel() {} });
      await createReplyInputAdmission({
        followupRun: createTestFollowupRun({ ...target, config: cfg }),
        replyOperation: operation,
        runId,
        sourceTurnId: runId,
        sessionKey: target.sessionKey,
        storePath,
        setEntry() {},
      }).admitUserTurn(recorder);
      const requester = loadExactSessionEntry(target)?.entry.lifecycleRestartRequester;
      expect(requester).toEqual({
        runId,
        sessionId: target.sessionId,
        sourceInputId: runId,
        operatorSource,
      });
      await persistGatewaySessionLifecycleEvent({
        sessionKey: target.sessionKey,
        event: {
          runId,
          sessionId: target.sessionId,
          ts: Date.now(),
          data: { phase: "end", yielded: true, livenessState: "paused", stopReason: "end_turn" },
        },
      });
      subagentRuns.set(
        childRunId,
        createSubagentRunRecord({
          runId: childRunId,
          childSessionKey: child.sessionKey,
          childAgentId: child.agentId,
          childSessionIdentity: { sessionId: child.sessionId },
          requesterSessionKey: target.sessionKey,
          requesterAgentId: target.agentId,
          completionRequesterSessionId: target.sessionId,
          completionRequesterLifecycleRevision: "accepted-yield-revision",
          expectsCompletionMessage: true,
          requesterSettleWake: {
            status: "pending",
            attemptCount: 0,
            requesterYieldBatch: true,
            requesterRunId: runId,
            batchRunIds: [childRunId],
          },
        }),
      );
      // Finalization retains the run context, but no runtime-start event has
      // established backend receipt ownership for this accepted input.
      operation.freezeAbort();
      expect(hasCommittedReplyOperationOutcome(operation)).toBe(true);
      expect(findSessionControllerOperationByRunId(runId)).toBe(operation);
      const selected = await selectLiveRestartResumeSessions(
        cfg,
        createRestartResumeSummary("shutdown"),
      );
      expect(
        [...selected.values()].find((session) => session.sessionKey === target.sessionKey),
      ).toMatchObject({
        needsResume: true,
        independentOperatorSource: false,
        sourceRunId: runId,
      });
      await persistRunningSessionsForRestart({ cfg });
      expect(loadExactSessionEntry(target)?.entry.resumeAfterRestart).toEqual({
        sourceInputId: runId,
        operatorSource,
      });
    } finally {
      subagentRuns.delete(childRunId);
      releaseAgentRunContext(childRunId, childClaim);
      releaseAgentRunContext(runId, claim);
      recorder.finishPendingInput?.("interrupted", "failed");
      await recorder.waitForPendingInputSettlement?.();
    }
  }));
