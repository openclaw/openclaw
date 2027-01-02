import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  createSubagentRunRecord,
  type SubagentRunRecordOverrides,
} from "../agents/subagent-test-fixtures.test-helpers.js";
import { isWaitingBehindNamedRestartStop } from "../agents/subagents/announce/subagent-announce.requester-settle-state.js";
import * as announceRuntime from "../agents/subagents/announce/subagent-announce.runtime.js";
import { deliverLateExecCompletion } from "../agents/subagents/registry/subagent-late-exec-completion.js";
import { createLifecycleControllerFixture } from "../agents/subagents/registry/subagent-registry-lifecycle-controller.test-support.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "../agents/subagents/registry/subagent-registry-persistence.js";
import { createSubagentManagerTestOptions } from "../agents/subagents/registry/subagent-registry-queued-recovery.test-support.js";
import { createSubagentRunManager } from "../agents/subagents/registry/subagent-registry-run-manager.js";
import { saveSubagentRegistryChangesToSqlite } from "../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { clearSubagentRunsReadCacheForTest } from "../agents/subagents/registry/subagent-registry-state.js";
import { settleRestartInterruptedSubagentRun } from "../agents/subagents/registry/subagent-registry-sweep-settle.js";
import { observeRootWork } from "../agents/subagents/registry/subagent-registry.browser-cleanup.test-support.js";
import { retireSubagentObligations } from "../agents/subagents/registry/subagent-registry.js";
import * as registry from "../agents/subagents/registry/subagent-registry.js";
import { writeSubagentRunValuesInDatabase } from "../agents/subagents/registry/subagent-registry.store.kernel.js";
import { buildRequesterSettleWakeIdentity } from "../agents/subagents/registry/subagent-requester-settle-identity.js";
import * as runGeneration from "../agents/subagents/registry/subagent-run-generation.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { appendSessionTranscriptReport } from "../config/sessions/session-accessor.js";
import * as entryStore from "../config/sessions/session-accessor.sqlite-entry.js";
import {
  applySessionEntryOperation,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.sqlite-entry.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { readSessionQueuedInputPage } from "../config/sessions/session-pending-input-history.js";
import { readSessionSubmittedInput } from "../config/sessions/session-pending-input-source.js";
import * as pendingStore from "../config/sessions/session-pending-input-store.js";
import * as withdrawal from "../config/sessions/session-pending-input-withdrawal.js";
import type { SessionPendingInputRow } from "../config/sessions/session-pending-input.types.js";
import * as restartRecovery from "../config/sessions/session-restart-recovery.js";
import { resolvePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import { loadSessionTranscriptEvents } from "../config/sessions/session-transcript-events.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import {
  getGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { captureWaitingRestartTurns } from "../sessions/session-restart-waiting-turns.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { ensureSessionPendingInputsSchema } from "../state/openclaw-agent-pending-inputs-schema.js";
import {
  closeOpenClawStateDatabaseAsync,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { gatewayWithRole } from "./operator-role.test-support.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import * as operatorRecovery from "./operator-run-recovery.js";
import {
  createOperatorRecoveryFixture,
  pairedOperator,
  persistDevices,
} from "./operator-run-recovery.test-support.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./operator-scopes.js";
import { continueSessionQueuedInputs } from "./queued-chat-inputs.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { createContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { SharedGatewaySessionGenerationState } from "./server-shared-auth-generation.js";
import * as admission from "./session-restart-resume-admission-queue.js";
import { prepareRestartCompletionCustody } from "./session-restart-resume-custody.js";
import { prepareRestartStores } from "./session-restart-resume-discovery.js";
import { resumeMarkedSessions } from "./session-restart-resume.js";
import * as systemTurnAuthority from "./session-sharing-authorization-async.js";

function revokePairedDevice(stateDir: string, device: ReturnType<typeof pairedOperator>) {
  persistDevices(
    stateDir,
    [{ ...device, tokens: { operator: { ...device.tokens!.operator!, revokedAtMs: 2 } } }],
    "both",
  );
}

type WokenAs = { profileId?: string; scopes?: readonly string[] };

const MISSING_SOURCE_NOTICE =
  "OpenClaw did not deliver a background task's result. The original requester's sign-in was not saved, so its permissions cannot be checked. Send a new message to start the task with your current permissions.";

it("only restores a batch of private results blocked by the acknowledged named Stop", () => {
  const stopped = {
    sessionId: "session",
    updatedAt: 1,
    lastRunId: "interrupted",
    namedRestartStopRunId: "interrupted",
    status: "killed" as const,
    abortedLastRun: true,
  };
  const input = { runId: "private-run", message: "Earlier completion" };
  const child = createSubagentRunRecord({
    runId: "child",
    childSessionKey: "agent:main:subagent:child",
    requesterSessionKey: "agent:main:parent",
    completionTarget: "parent",
  });
  const wake = {
    status: "dispatching" as const,
    attemptCount: 1,
    batchRunIds: ["child"],
    privateInput: input,
  };
  const waiting = {
    state: "waiting" as const,
    at: 2,
    runId: input.runId,
    blockingRunId: "interrupted",
  };
  const record = {
    ...child,
    requesterSettleWake: wake,
    delivery: { status: "pending" as const, requesterDelivery: waiting },
  };
  expect(isWaitingBehindNamedRestartStop(stopped, [record])).toBe(true);
  expect(
    isWaitingBehindNamedRestartStop({ ...stopped, activeWriterRunId: "interrupted" }, [record]),
  ).toBe(true);
  expect(
    isWaitingBehindNamedRestartStop({ ...stopped, activeWriterRunId: "replacement" }, [record]),
  ).toBe(false);
  expect(
    isWaitingBehindNamedRestartStop({ ...stopped, namedRestartStopRunId: undefined }, [record]),
  ).toBe(false);
  for (const unrelated of [
    { ...record, suppressCompletionDelivery: true },
    {
      ...record,
      requesterSettleWake: { ...wake, privateInput: { ...input, privateOnly: false as const } },
    },
    { ...record, requesterSettleWake: { ...wake, privateInput: { ...input, runId: "other" } } },
    {
      ...record,
      delivery: { ...record.delivery, requesterDelivery: { ...waiting, blockingRunId: "other" } },
    },
  ]) {
    expect(isWaitingBehindNamedRestartStop(stopped, [record, unrelated])).toBe(false);
  }
});

it.each([
  { requester: "pending shell then session Stop", ended: false, correction: false },
  { requester: "named then session Stop", ended: false, correction: false },
  { requester: "preserved", ended: false, correction: false },
  { requester: "preserved without a row", ended: false, correction: false },
  { requester: "retry preserves unstaged", ended: false, correction: false },
  { requester: "retry clears unstaged", ended: false, correction: false },
  { requester: "preserve new input on clear", ended: false, correction: false },
  { requester: "legacy clear", ended: false, correction: false },
  { requester: "delivered clear", ended: false, correction: false },
  { requester: "generic marker", ended: false, correction: false },
  { requester: "replaced terminal run", ended: false, correction: false },
  { requester: "missed during discovery", ended: false, correction: false },
  { requester: "replaced without a row", ended: false, correction: false },
  { requester: "replaced before selection", ended: false, correction: false },
  { requester: "replaced before commit", ended: false, correction: false },
  { requester: "preserved with failed peer", ended: false, correction: false },
  { requester: "joined clear after preserve", ended: false, correction: false },
  { requester: "revoked clear", ended: false, correction: false },
  { requester: "revoked joined clear after preserve", ended: false, correction: false },
  { requester: "expired clear joining named Stop", ended: false, correction: false },
  { requester: "expired clear at marker commit", ended: false, correction: false },
  { requester: "historical", ended: false, correction: false },
  { requester: "current", ended: false, correction: false },
  { requester: "current", ended: true, correction: false },
  { requester: "current", ended: false, correction: "role" },
  { requester: "current", ended: false, correction: "revoked" },
  { requester: "current", ended: false, correction: "rotated" },
  { requester: "current", ended: false, correction: "scope" },
  { requester: "current", ended: false, correction: "store" },
  { requester: "current", ended: false, correction: "superseded" },
  { requester: "current", ended: false, correction: "stopped" },
] as const)(
  "retains private queued-input bytes with $requester custody when ended=$ended, correction=$correction",
  ({ requester, ended, correction }) =>
    withOpenClawTestState(
      {
        scenario: "minimal",
        env: {
          OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1",
          ...(correction === "scope" ? { OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE: "new" } : {}),
        },
      },
      async ({ stateDir }) => {
        setRuntimeConfigSnapshot({});
        const sessionKey = "agent:main:dashboard:queued-completion";
        const target = {
          agentId: "main",
          physicalAgentId: "main",
          storePath: resolvePhysicalSessionStorePath({ agentId: "main", sessionKey }),
          sessionKey,
          sessionId: "queued-completion",
        };
        const context = createContext();
        context.resolveGatewayContext = () => context;
        const current =
          requester !== "historical"
            ? await createOperatorRecoveryFixture({
                stateDir,
                profileId: ensureProfileForEmail("queued-requester@example.test").id,
                context,
                config: {},
                scopes: [READ_SCOPE, WRITE_SCOPE],
                device: pairedOperator(),
                sharedGeneration: correction === "rotated" ? "previous" : undefined,
                sessionKey: target.sessionKey,
                sessionId: target.sessionId,
              })
            : undefined;
        const requesterOperatorSource = current
          ? captureQueuedOperatorRecoverySource(current.sourceAuthority)
          : undefined;
        if (current) {
          expect(requesterOperatorSource?.kind).toBe("gateway");
        }
        const entry = {
          sessionId: target.sessionId,
          lifecycleRevision: "queued-revision",
          updatedAt: 1,
          ...(current ? { createdActor: current.entry.createdActor } : {}),
        };
        replaceSessionEntrySync(target, entry);
        const retryClear = requester === "retry clears unstaged";
        const accessRetry = retryClear || requester === "retry preserves unstaged";
        const unstaged = requester === "preserved without a row" || accessRetry;
        const withoutRow = unstaged || requester === "replaced without a row";
        const replacedTerminal = requester === "replaced terminal run";
        const generic = requester === "generic marker" || replacedTerminal;
        const missed = requester === "missed during discovery";
        const delivered = requester === "delivered clear";
        const newInput = requester === "preserve new input on clear";
        const legacyClear = requester === "legacy clear";
        const clear =
          newInput ||
          legacyClear ||
          delivered ||
          requester === "generic marker" ||
          missed ||
          retryClear;
        const replaced =
          requester === "replaced without a row" ||
          requester === "replaced before selection" ||
          requester === "replaced before commit" ||
          replacedTerminal;
        const joining = requester === "expired clear joining named Stop";
        const revokeMarker = joining || requester === "expired clear at marker commit";
        const lateClear =
          revokeMarker ||
          requester === "joined clear after preserve" ||
          requester === "revoked joined clear after preserve";
        const revokeClear =
          revokeMarker ||
          requester === "revoked clear" ||
          requester === "revoked joined clear after preserve";
        const clearError = new Error(
          revokeClear ? "Stop request expired" : "Queue storage unavailable",
        );
        const failedPeer =
          lateClear || revokeClear || requester === "preserved with failed peer"
            ? { ...target, sessionKey: "agent:main:dashboard:peer", sessionId: "peer-session" }
            : undefined;
        if (failedPeer) {
          const peerEntry = {
            ...entry,
            sessionId: failedPeer.sessionId,
            lifecycleRevision: "peer-revision",
          };
          replaceSessionEntrySync(failedPeer, peerEntry);
          replaceSessionEntrySync(failedPeer, {
            ...peerEntry,
            ...(lateClear
              ? { lifecycleRunId: "peer-interrupted", activeWriterRunId: "peer-interrupted" }
              : {}),
            resumeAfterRestart: {
              sourceRunId: "peer-interrupted",
              operatorSource: requesterOperatorSource,
            },
          });
        }
        const shell = requester === "pending shell then session Stop";
        const broadened = shell || requester === "named then session Stop";
        const stopped =
          broadened || requester === "preserved" || failedPeer || replaced || unstaged || clear;
        if (stopped) {
          replaceSessionEntrySync(target, {
            ...entry,
            ...(broadened
              ? { lifecycleRunId: "interrupted", activeWriterRunId: "interrupted" }
              : {}),
            ...(delivered
              ? {
                  lifecycleRunId: "interrupted",
                  pendingFinalDelivery: {
                    kind: "transport-only",
                    intentId: "intent-interrupted",
                    sourceRunId: "interrupted",
                    createdAt: 1,
                    deliveries: [{ id: "delivery-0", state: "delivered" }],
                  },
                }
              : {}),
            ...(legacyClear
              ? {
                  status: "interrupted",
                  abortedLastRun: true,
                  mainRestartRecovery: { cycleId: "old-cycle" },
                }
              : generic
                ? {
                    lifecycleRunId: "interrupted",
                    activeWriterRunId: "interrupted",
                    resumeAfterRestart: {},
                  }
                : {
                    resumeAfterRestart: {
                      sourceRunId: "interrupted",
                      operatorSource: requesterOperatorSource,
                    },
                  }),
          });
          if (shell) {
            await applySessionEntryOperation(target, {
              kind: "shell-call",
              runId: "interrupted",
              call: { callId: "unresolved", key: "unresolved-receipt" },
            });
          }
        }
        if (correction === "scope") {
          replaceSessionEntrySync(target, { ...entry, lifecycleRestartScope: "previous" });
        }
        const requesterStorePath =
          correction === "store" ? path.join(stateDir, "previous.sqlite") : target.storePath;
        if (correction === "store") {
          replaceSessionEntrySync({ ...target, storePath: requesterStorePath }, entry);
        }
        const savedTranscript = "Previously saved task transcript";
        expect(
          await appendSessionTranscriptReport(target, {
            kind: "custom",
            customTypes: ["openclaw.system-note"],
            selectReport: () => ({
              customType: "openclaw.system-note",
              content: savedTranscript,
              display: true,
            }),
          }),
        ).toMatchObject({ ok: true });
        const transcriptBefore = await loadSessionTranscriptEvents(target);
        const runId = correction
          ? "announce:late-exec:queued-child:command-result"
          : `announce:requester-settle:main:${target.sessionKey}:queued-child`;
        const raw = "Accepted private completion";
        const storedChild = {
          runId: "queued-child",
          childSessionKey: "agent:main:subagent:queued-child",
          childAgentId: "main",
          childSessionIdentity: { sessionId: "queued-child", lifecycleRevision: "child-revision" },
          requesterSessionKey: target.sessionKey,
          requesterAgentId: target.agentId,
          requesterStorePath,
          completionRequesterSessionId: entry.sessionId,
          completionRequesterLifecycleRevision: entry.lifecycleRevision,
          completionTarget: "parent",
          ...(!correction && current && !ended ? { collect: true } : {}),
          ...(requesterOperatorSource ? { requesterOperatorSource } : {}),
          task: "Preserve the private completion",
          cleanup: "keep",
          createdAt: 1,
          expectsCompletionMessage: true,
          execution: { status: "terminal", startedAt: 1, endedAt: 2 },
          completion: { required: true, resultText: raw },
          delivery: {
            status: "pending",
            requesterDelivery: { state: "waiting", runId, at: 2 },
          },
          requesterSettleWake: correction
            ? undefined
            : {
                status: "dispatching",
                attemptCount: 1,
                batchRunIds: ["queued-child"],
                privateInput: { runId, message: raw },
              },
          ...(correction
            ? {
                watchdogStopped: true,
                lateExecCompletion: {
                  runId: "command-result",
                  pendingMessage: raw,
                  turnTainted: true,
                },
                execution: {
                  status: "terminal",
                  startedAt: 1,
                  endedAt: 2,
                  outcome: { status: "error", error: "run stalled" },
                },
                delivery: {
                  status: "delivered",
                  requesterDelivery: { state: "consumed", runId: "original-failure", at: 2 },
                },
              }
            : {}),
        };
        if (correction) {
          replaceSessionEntrySync(
            { ...target, sessionKey: storedChild.childSessionKey },
            { ...storedChild.childSessionIdentity, updatedAt: 1 },
          );
        }
        runOpenClawStateWriteTransaction((database) =>
          writeSubagentRunValuesInDatabase(
            database,
            [
              {
                run_id: storedChild.runId,
                child_session_key: storedChild.childSessionKey,
                requester_session_key: target.sessionKey,
                controller_session_key: null,
                requester_store_path: requesterStorePath,
                controller_store_path: null,
                created_at: 1,
                payload_json: JSON.stringify({ parentCompletion: storedChild }),
              },
            ],
            [],
          ),
        );
        const messageJson = JSON.stringify({
          role: "user",
          content: raw,
          timestamp: 2,
          idempotencyKey: `${runId}:user`,
          provenance: {
            kind: "inter_session",
            sourceTool: "subagent_settle",
            sourceSessionKey: storedChild.childSessionKey,
          },
        });
        const database = openOpenClawAgentDatabase({ agentId: target.agentId });
        ensureSessionPendingInputsSchema(database.db);
        const insertPending = database.db.prepare(`INSERT INTO session_pending_inputs (
      input_id, session_key, session_id, idempotency_key, run_id, request_hash,
      message_json, lifecycle_generation, state, accepted_at, consumed_event_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, NULL)`);
        if (!withoutRow) {
          insertPending.run(
            "queued-input",
            target.sessionKey,
            target.sessionId,
            `${runId}:user`,
            runId,
            "request:release-request-hash",
            messageJson,
            "release-generation",
            2,
          );
        }
        if (newInput) {
          insertPending.run(
            "current-input",
            target.sessionKey,
            target.sessionId,
            "current:user",
            "current",
            "request:current-request-hash",
            JSON.stringify({
              role: "user",
              content: "later",
              timestamp: 3,
              idempotencyKey: "current:user",
            }),
            getAgentEventLifecycleGeneration(),
            3,
          );
        }
        if (failedPeer) {
          insertPending.run(
            "failed-input",
            failedPeer.sessionKey,
            failedPeer.sessionId,
            "failed:user",
            "failed",
            "request:peer-request-hash",
            JSON.stringify({
              role: "user",
              content: "later",
              timestamp: 2,
              idempotencyKey: "failed:user",
            }),
            "release-generation",
            2,
          );
        }
        await closeOpenClawAgentDatabasesAsync(stateDir);
        await closeOpenClawStateDatabaseAsync();
        clearSubagentRunsReadCacheForTest();
        try {
          expect(await restoreSubagentRunsFromDisk({ runs: subagentRuns })).toBe(1);
          const child = subagentRuns.get(storedChild.runId)!;
          if (correction) {
            expect(child.lateExecCompletion).toEqual(storedChild.lateExecCompletion);
          } else {
            expect(child.requesterSettleWake?.privateInput).toEqual({ runId, message: raw });
          }
          expect(subagentRuns.isCompletionAuthorityRetired(child)).toBe(true);
          const lifetime = new AbortController();
          const restart = { context, signal: lifetime.signal, log: { warn: vi.fn() } };
          if (stopped) {
            const before = (await readSessionQueuedInputPage(target)).rows;
            expect(before).toHaveLength(withoutRow ? 0 : newInput ? 2 : 1);
            const create = admission.createRestartAdmissionQueue;
            const waiting = createDeferredCore();
            const release = createDeferredCore();
            using queue = vi
              .spyOn(admission, "createRestartAdmissionQueue")
              .mockImplementation((n) => {
                const actual = create(n);
                const occupied = Array.from({ length: n }, () =>
                  actual.acquire(restart.signal, () => false),
                );
                void release.promise.then(async () => {
                  for (const free of await Promise.all(occupied)) {
                    free();
                  }
                });
                return {
                  acquire(signal, human, kind) {
                    const permit = actual.acquire(signal, human, kind);
                    if (kind !== "custody") {
                      waiting.resolve();
                    }
                    return permit;
                  },
                };
              });
            using resume = vi.spyOn(registry, "resumeSubagentRun").mockImplementation(() => {});
            const readOrphans = withdrawal.listOrphanedSessionPendingInputTargets;
            using scan = vi.spyOn(withdrawal, "listOrphanedSessionPendingInputTargets");
            if (missed) {
              scan.mockRejectedValue(new Error("Queue scan unavailable"));
            }
            const recovery = resumeMarkedSessions(restart);
            try {
              await Promise.race([waiting.promise, recovery]);
              expect(queue).toHaveBeenCalled();
              const capture = (storePath: string) =>
                captureWaitingRestartTurns(
                  {
                    agentId: target.agentId,
                    storePath,
                    sessionKeys: [sessionKey],
                    sessionId: target.sessionId,
                    ...(legacyClear ? {} : { runId: "interrupted" }),
                  },
                  context.resolveGatewayContext,
                );
              expect(capture(path.join(stateDir, "other.sqlite")).turns).toHaveLength(0);
              const stop = capture(target.storePath);
              const replaceRun = () =>
                replaceSessionEntrySync(target, {
                  ...entry,
                  resumeAfterRestart: {
                    sourceRunId: "replacement",
                    operatorSource: requesterOperatorSource,
                  },
                });
              if (
                requester === "replaced without a row" ||
                requester === "replaced before selection"
              ) {
                replaceRun();
              }
              const acknowledge = restartRecovery.acknowledgeRestartResumeMarker;
              using marker = vi.spyOn(restartRecovery, "acknowledgeRestartResumeMarker");
              const notify = restartRecovery.recordInterruptedShellNotice;
              using notice = shell
                ? vi.spyOn(restartRecovery, "recordInterruptedShellNotice")
                : undefined;
              if (broadened) {
                const stale = capture(target.storePath);
                const broaden = async () => {
                  expect(capture(target.storePath).turns).toHaveLength(0);
                  expect(stale.stop({ runId: "interrupted" })).toBe(false);
                  expect(await readSessionEntryReadOnlyInWorker(target)).toMatchObject({
                    namedRestartStopRunId: "interrupted",
                    lastRunId: "interrupted",
                  });
                  const joined = captureWaitingRestartTurns(
                    {
                      sessionKeys: [sessionKey],
                      agentId: target.agentId,
                      sessionId: target.sessionId,
                    },
                    context.resolveGatewayContext,
                  );
                  expect(joined.stop()).toBe(true);
                };
                if (notice) {
                  notice.mockImplementationOnce(async (params) => {
                    const count = await notify(params);
                    expect(count).toBe(1);
                    await broaden();
                    return count;
                  });
                } else {
                  marker.mockImplementationOnce(async (...args) => {
                    const confirmed = await acknowledge(...args);
                    expect(confirmed).toBe(true);
                    await broaden();
                    return confirmed;
                  });
                }
              }
              if (requester === "replaced before commit" || replacedTerminal) {
                marker.mockImplementationOnce(async (...args) => {
                  if (replacedTerminal) {
                    replaceSessionEntrySync(target, {
                      ...entry,
                      lastRunId: "replacement",
                      resumeAfterRestart: {},
                    });
                  } else {
                    replaceRun();
                  }
                  return await acknowledge(...args);
                });
              }
              if (missed) {
                expect(scan).toHaveBeenCalledTimes(4);
                scan.mockImplementation(readOrphans);
              }
              using authority = vi.spyOn(systemTurnAuthority, "prepareSessionSystemTurnAuthority");
              if (accessRetry) {
                authority.mockRejectedValue(new GatewayOperatorAccessUnavailableError());
                release.resolve();
                await recovery;
                expect(authority).toHaveBeenCalled();
              }
              expect(
                stop.stop(
                  clear || replaced
                    ? { clearQueued: true }
                    : { runId: broadened ? "interrupted" : undefined },
                ),
              ).toBe(true);
              await stop.settle();
              if (broadened) {
                expect(notice ?? marker).toHaveBeenCalledOnce();
                if (notice) {
                  expect(marker).not.toHaveBeenCalled();
                }
                const settled = await readSessionEntryReadOnlyInWorker(target);
                expect(settled).toMatchObject({ status: "killed", lastRunId: "interrupted" });
                expect(settled?.namedRestartStopRunId).toBeUndefined();
              }
              if (clear || unstaged) {
                const saved = await readSessionEntryReadOnlyInWorker(target);
                expect(saved).toBeDefined();
                expect(saved?.resumeAfterRestart).toBeUndefined();
                if (legacyClear) {
                  expect(saved?.mainRestartRecovery).toBeUndefined();
                  expect(saved?.status).toBe("interrupted");
                }
                if (delivered) {
                  expect(saved).toMatchObject({ status: "done", lastRunId: "interrupted" });
                }
                if (generic) {
                  expect(saved?.lastRunId).toBe("interrupted");
                }
                if (missed) {
                  expect(scan).toHaveBeenCalledTimes(5);
                }
                if (clear && !withoutRow) {
                  expect(
                    await readSessionSubmittedInput(target, `${runId}:user`, {
                      includeSource: true,
                    }),
                  ).toMatchObject({
                    source: "pending",
                    state: "cancelled",
                    endCause: "user-stop",
                  });
                }
              }
              if (replaced) {
                if (replacedTerminal) {
                  expect(marker).toHaveBeenCalledOnce();
                  expect(await readSessionEntryReadOnlyInWorker(target)).toMatchObject({
                    lastRunId: "replacement",
                    resumeAfterRestart: {},
                  });
                } else {
                  expect(marker).toHaveBeenCalledTimes(
                    requester === "replaced before commit" ? 1 : 0,
                  );
                  expect(
                    (await readSessionEntryReadOnlyInWorker(target))?.resumeAfterRestart
                      ?.sourceRunId,
                  ).toBe("replacement");
                }
              }
              if (failedPeer) {
                const peer = captureWaitingRestartTurns(
                  {
                    agentId: failedPeer.agentId,
                    sessionKeys: [failedPeer.sessionKey],
                    sessionId: failedPeer.sessionId,
                    runId: "peer-interrupted",
                  },
                  context.resolveGatewayContext,
                );
                expect(peer.turns).toHaveLength(1);
                expect((await readSessionQueuedInputPage(failedPeer)).rows).toMatchObject([
                  { input_id: "failed-input", state: "queued" },
                ]);
                const captureQueue = () =>
                  captureWaitingRestartTurns(
                    {
                      agentId: failedPeer.agentId,
                      sessionKeys: [failedPeer.sessionKey],
                      sessionId: failedPeer.sessionId,
                      clearQueued: true,
                    },
                    context.resolveGatewayContext,
                  );
                if (lateClear && !joining) {
                  expect(peer.stop({ runId: "peer-interrupted" })).toBe(true);
                  await peer.settle();
                  expect(await readSessionEntryReadOnlyInWorker(failedPeer)).toMatchObject({
                    namedRestartStopRunId: "peer-interrupted",
                  });
                }
                const prepare = pendingStore.preparePendingInputStore;
                using write = vi.spyOn(pendingStore, "preparePendingInputStore");
                const caller = new AbortController();
                const patch = entryStore.patchSessionEntryCore;
                using revocation = revokeMarker
                  ? vi.spyOn(entryStore, "patchSessionEntryCore")
                  : undefined;
                if (revocation) {
                  revocation.mockImplementation((scope, update, options) =>
                    patch(
                      scope,
                      (...args) => {
                        const result = update(...args);
                        if (
                          scope.sessionKey === failedPeer.sessionKey &&
                          args[0].namedRestartStopRunId === "peer-interrupted"
                        ) {
                          caller.abort(clearError);
                        }
                        return result;
                      },
                      options,
                    ),
                  );
                  if (joining) {
                    expect(peer.stop({ runId: "peer-interrupted" })).toBe(true);
                  }
                } else if (revokeClear) {
                  write.mockImplementationOnce(async (...args) => {
                    const pending = await prepare(...args);
                    const mutate = pending.mutate;
                    pending.mutate = (input, guard, publish) =>
                      mutate(
                        input,
                        (...phase) => {
                          if (phase[0] === "commit") {
                            caller.abort(clearError);
                          }
                          guard(...phase);
                        },
                        publish,
                      );
                    return pending;
                  });
                } else {
                  write.mockRejectedValueOnce(clearError);
                }
                const attempts = lateClear ? [captureQueue(), captureQueue()] : [peer];
                for (const [index, attempt] of attempts.entries()) {
                  expect(
                    attempt.stop({
                      clearQueued: true,
                      assertCurrent: index === 0 ? () => caller.signal.throwIfAborted() : undefined,
                    }),
                  ).toBe(true);
                }
                if (joining) {
                  await expect(peer.settle()).rejects.toThrow(clearError.message);
                }
                for (const attempt of attempts) {
                  await expect(attempt.settle()).rejects.toThrow(clearError.message);
                }
                expect(caller.signal.aborted).toBe(revokeClear);
                if (lateClear) {
                  expect(captureQueue().turns).toHaveLength(0);
                  expect(
                    (await readSessionEntryReadOnlyInWorker(failedPeer))?.namedRestartStopRunId,
                  ).toBe(revokeMarker ? "peer-interrupted" : undefined);
                }
                if (revokeMarker) {
                  expect(write).not.toHaveBeenCalled();
                } else {
                  expect(write).toHaveBeenCalledExactlyOnceWith(
                    expect.objectContaining({
                      sessionKey: failedPeer.sessionKey,
                      sessionId: failedPeer.sessionId,
                    }),
                    expect.any(Function),
                  );
                }
              }
              if (!accessRetry) {
                expect(resume).not.toHaveBeenCalled();
              }
            } finally {
              release.resolve();
              if (accessRetry) {
                lifetime.abort();
              }
              await Promise.allSettled([recovery]);
            }
            if (failedPeer) {
              await expect(recovery).rejects.toThrow(clearError.message);
            } else {
              await recovery;
            }
            const remaining = (await readSessionQueuedInputPage(target)).rows;
            expect(remaining).toEqual(
              clear ? before.filter((row) => row.input_id === "current-input") : before,
            );
            expect(resume.mock.calls.map(([resumed]) => resumed)).toEqual(
              clear ? [] : [child.runId],
            );
            if (failedPeer) {
              expect((await readSessionQueuedInputPage(failedPeer)).rows).toMatchObject([
                { input_id: "failed-input", state: "queued" },
              ]);
            }
            return;
          }
          const stores = await prepareRestartStores(restart, [target]);
          const custody = await prepareRestartCompletionCustody(restart, stores![0]!);
          const before = (await readSessionQueuedInputPage(target)).rows;
          expect(before).toHaveLength(1);
          const row = before[0]!;
          expect(row).toMatchObject({
            message_json: messageJson,
            request_hash: "request:release-request-hash",
            origin_source_json: null,
            end_cause: null,
          });
          expect(subagentRuns.isCompletionAuthorityRetired(child)).toBe(
            Boolean(correction) || requester !== "current",
          );
          if (current) {
            expect(
              custody.ownsInput(
                { ...row, run_id: `${runId}:other`, idempotency_key: `${runId}:other:user` },
                target.agentId,
              ),
            ).toBe(false);
            expect(custody.ownsInput(row, "other-agent")).toBe(false);
            if (correction) {
              expect(
                custody.ownsInput({ ...row, session_id: "other-transcript" }, target.agentId),
              ).toBe(false);
            }
            const foreignSource = JSON.parse(row.message_json);
            foreignSource.provenance.sourceSessionKey = "agent:main:subagent:unrelated";
            expect(
              custody.ownsInput(
                { ...row, message_json: JSON.stringify(foreignSource) },
                target.agentId,
              ),
            ).toBe(false);
          }
          if (correction === "scope" || correction === "store") {
            expect(stores![0]!.outOfScope.has(target.sessionKey)).toBe(correction === "scope");
            expect.soft(custody.ownsInput(row, target.agentId)).toBe(false);
            const dispatch = vi
              .spyOn(announceRuntime, "dispatchGatewayMethodInProcess")
              .mockResolvedValue({ status: "ok", inputProcessingCompleted: true });
            try {
              await deliverLateExecCompletion(child, () => context);
              expect(dispatch).not.toHaveBeenCalled();
              expect((await readSessionQueuedInputPage(target)).rows).toEqual(
                correction === "store" ? before : [],
              );
              expect(subagentRuns.get(child.runId)?.lateExecCompletion?.settled).toBe(true);
            } finally {
              dispatch.mockRestore();
            }
            return;
          }
          await continueSessionQueuedInputs(context, target, {
            ...restart,
            assertCurrent: custody.assertCurrent,
            ownsInput: (queued) => custody.ownsInput(queued, target.agentId),
            ...(ended ? { endCause: "restart-unrecoverable" as const } : {}),
          });
          expect((await readSessionQueuedInputPage(target)).rows).toEqual(
            current && !ended ? before : [],
          );
          expect(custody.ownsInput(row, target.agentId)).toBe(requester === "current");
          expect(
            await readSessionSubmittedInput(target, `${runId}:user`, { includeSource: true }),
          ).toMatchObject({
            source: "pending",
            state: current && !ended ? "queued" : "cancelled",
            ...(current && !ended ? {} : { endCause: "restart-unrecoverable" }),
            message: JSON.parse(messageJson),
          });
          expect(subagentRuns.get(child.runId)?.completion).toEqual(storedChild.completion);
          const transcriptAfter = await loadSessionTranscriptEvents(target);
          expect(transcriptAfter).toEqual(expect.arrayContaining(transcriptBefore));
          expect(JSON.stringify(transcriptAfter)).not.toContain(raw);
          if (correction && current) {
            if (correction === "stopped") {
              await retireSubagentObligations(child, () => {}, { requesterNotified: true });
            } else if (correction === "superseded") {
              const manager = createSubagentRunManager(
                createSubagentManagerTestOptions(subagentRuns, vi.fn()),
              );
              await manager.registerSubagentRun({
                runId: "successor",
                childSessionKey: child.childSessionKey,
                childAgentId: target.agentId,
                sessionEntry: child.childSessionIdentity,
                requesterSessionKey: target.sessionKey,
                requesterDisplayKey: "requester",
                task: "A different assignment",
                cleanup: "keep",
                queued: true,
              });
            } else if (correction === "rotated") {
              context.sharedGatewaySessionGenerationState = new SharedGatewaySessionGenerationState(
                { current: "new", required: null },
              );
              await expect(current.restore()).rejects.toMatchObject({ refusal: "sign-in-ended" });
            } else if (correction === "revoked") {
              revokePairedDevice(stateDir, pairedOperator());
              await expect(current.restore()).rejects.toMatchObject({ refusal: "sign-in-ended" });
            } else {
              current.setConfig({
                gateway: gatewayWithRole("reader", {
                  scopes: ["operator.read"],
                  agents: "*",
                  sessions: { others: "none" },
                }),
              });
              await expect(current.restore()).rejects.toMatchObject({ refusal: "role-denies" });
            }
            const discard = vi
              .spyOn(withdrawal, "discardSessionPendingInput")
              .mockRejectedValueOnce(new Error("Session store temporarily unavailable"));
            try {
              await deliverLateExecCompletion(child, () => context);
            } finally {
              discard.mockRestore();
            }
            expect((await readSessionQueuedInputPage(target)).rows).toEqual([]);
            expect(subagentRuns.get(child.runId)).toMatchObject({
              execution: storedChild.execution,
              delivery: storedChild.delivery,
              lateExecCompletion: { runId: "command-result", settled: true },
            });
            expect(custody.ownsInput(row, target.agentId)).toBe(false);
          } else if (current) {
            expect(context.logGateway.warn).not.toHaveBeenCalled();
            if (!ended && child.requesterSettleWake) {
              const acceptedRunId = "accepted-child";
              const inputRunId = runId.replace(child.runId, acceptedRunId);
              const rekeyedInput = {
                ...row,
                run_id: inputRunId,
                idempotency_key: `${inputRunId}:user`,
              };
              const rekeyed = runGeneration.copySubagentRunRuntimeOwner(child, {
                ...child,
                runId: acceptedRunId,
                swarmRunId: child.runId,
                requesterSettleWake: { ...child.requesterSettleWake, batchRunIds: [acceptedRunId] },
              });
              const retained = Array.from({ length: 8 }, (_, index) => ({
                ...child,
                runId: `history-${index}`,
                childSessionKey: `agent:main:subagent:history-${index}`,
                requesterSettleWake: undefined,
              }));
              for (const retainedRun of retained) {
                subagentRuns.set(retainedRun.runId, retainedRun);
              }
              const otherWake = {
                ...child,
                runId: "unowned-child",
                swarmRunId: child.runId,
                childSessionKey: "agent:main:subagent:unowned-child",
                requesterSettleWake: {
                  ...child.requesterSettleWake,
                  batchRunIds: ["unowned-child"],
                },
              };
              subagentRuns.set(otherWake.runId, otherWake);
              subagentRuns.set(acceptedRunId, rekeyed);
              subagentRuns.publishQueuedSubagentRunRekey(child, rekeyed);
              subagentRuns.delete(child.runId);
              try {
                using compareOwner = vi.spyOn(runGeneration, "isSameSubagentRunOwner");
                expect(custody.ownsInput(rekeyedInput, target.agentId)).toBe(true);
                expect(compareOwner).toHaveBeenCalledTimes(1);
                const nextGeneration = runGeneration.copySubagentRunRuntimeOwner(rekeyed, {
                  ...rekeyed,
                  generation: (rekeyed.generation ?? 0) + 1,
                });
                subagentRuns.set(acceptedRunId, nextGeneration);
                expect(custody.ownsInput(rekeyedInput, target.agentId)).toBe(false);
                subagentRuns.set(acceptedRunId, rekeyed);
                subagentRuns.retireCompletionAuthority(rekeyed);
                expect(custody.ownsInput(rekeyedInput, target.agentId)).toBe(false);
              } finally {
                subagentRuns.delete(acceptedRunId);
                subagentRuns.delete(otherWake.runId);
                for (const retainedRun of retained) {
                  subagentRuns.delete(retainedRun.runId);
                }
              }
            }
            subagentRuns.retireCompletionAuthority(child);
            expect(custody.ownsInput(row, target.agentId)).toBe(false);
            const replacement = { ...child, generation: (child.generation ?? 0) + 1 };
            subagentRuns.set(child.runId, replacement);
            expect(subagentRuns.isCompletionAuthorityRetired(replacement)).toBe(false);
            expect(custody.ownsInput(row, target.agentId)).toBe(false);
          } else {
            expect(context.logGateway.warn).toHaveBeenCalledWith(
              expect.stringContaining(`Queued input ${runId} was not sent after restart`),
            );
          }
        } finally {
          const child = subagentRuns.get(storedChild.runId);
          if (child) {
            subagentRuns.retireCompletionAuthority(child);
          }
          if (correction === "superseded") {
            subagentRuns.delete("successor");
          }
          subagentRuns.delete(storedChild.runId);
          clearSubagentRunsReadCacheForTest();
        }
      },
    ),
);

async function deliverOwedNoticeAfterRestart(params: {
  createdActor?: InternalSessionEntry["createdActor"];
  requesterOperatorSource?: QueuedOperatorRecoverySource;
  context: GatewayRequestContext;
}): Promise<WokenAs | undefined> {
  const sessionKey = "agent:main:dashboard:settled-requester";
  const target = {
    agentId: "main",
    physicalAgentId: "main",
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
  };
  const entry = {
    sessionId: "settled-requester",
    lifecycleRevision: "original-revision",
    updatedAt: 1,
    ...(params.createdActor ? { createdActor: params.createdActor } : {}),
  };
  replaceSessionEntrySync({ ...target, sessionKey }, entry);
  const child = createSubagentRunRecord({
    runId: "owed-completion",
    childSessionKey: "agent:main:subagent:finished-child",
    requesterSessionKey: sessionKey,
    requesterAgentId: "main",
    requesterStorePath: target.storePath,
    completionRequesterSessionId: entry.sessionId,
    completionRequesterLifecycleRevision: entry.lifecycleRevision,
    expectsCompletionMessage: true,
    spawnMode: "session",
    completionTarget: "parent",
    ...(params.requesterOperatorSource
      ? { requesterOperatorSource: params.requesterOperatorSource }
      : {}),
    createdAt: Math.floor(performance.timeOrigin) - 10_000,
    startedAt: Math.floor(performance.timeOrigin) - 9_000,
    runTimeoutSeconds: 1,
  });
  subagentRuns.set(child.runId, child);
  subagentRuns.retireCompletionAuthority(child);
  try {
    const restart = {
      context: params.context,
      signal: new AbortController().signal,
      log: { warn: vi.fn() },
    };
    restart.context.resolveGatewayContext ??= () => restart.context;
    const recover = async (owed: boolean) => {
      const stores = await prepareRestartStores(restart, [target]);
      expect(stores?.[0]?.entries.some((row) => row.sessionKey === sessionKey)).toBe(owed);
      await prepareRestartCompletionCustody(restart, stores![0]!);
      expect(restart.log.warn.mock.calls).toEqual([]);
    };
    const received: string[] = [];
    let wokenAs: WokenAs | undefined;
    const controller = createLifecycleControllerFixture(
      {
        entry: child,
        runs: subagentRuns,
        realWorker: true,
        runSubagentAnnounceFlow: async (notice) => {
          const client = getPluginRuntimeGatewayRequestScope()?.client;
          wokenAs = {
            profileId: client?.internal?.operatorRunAuthority?.profileId,
            scopes: client?.connect.scopes,
          };
          if (notice.outcome?.status !== "error") {
            throw new Error("Missing interrupted outcome");
          }
          received.push(notice.outcome.error!);
          return "delivered";
        },
      },
      {
        callGateway: vi.fn(),
        cleanupBrowserSessionsForLifecycleEnd: vi.fn(async () => {}),
        ownersByEntry: new Map(),
      },
    );
    saveSubagentRegistryChangesToSqlite(subagentRuns, [child.runId]);
    const settle = async () => {
      const drain = observeRootWork();
      try {
        return await settleRestartInterruptedSubagentRun({
          runId: child.runId,
          entry: subagentRuns.get(child.runId)!,
          complete: controller.completeSubagentRun,
        });
      } finally {
        await drain();
      }
    };
    expect(await settle()).toBe(false);
    await recover(true);
    await settle();
    expect(received).toHaveLength(1);
    await recover(false);
    await settle();
    expect(received).toEqual([
      "The Gateway restarted without confirming this subagent's result. Remote work may still be running or may have finished. Check the original worker and its saved work before retrying.",
    ]);
    expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("delivered");
    return wokenAs;
  } finally {
    subagentRuns.delete(child.runId);
  }
}

it.each(["profile", "unattributed"] as const)(
  "refuses a completed child's missing %s requester without losing saved work",
  (requester) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const person = ensureGatewayOwnerProfile("Restart custody owner");
      const target = {
        agentId: "main",
        physicalAgentId: "main",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
        sessionKey: "agent:main:dashboard:missing-requester",
        sessionId: "missing-requester",
      };
      const entry = {
        sessionId: target.sessionId,
        lifecycleRevision: "original-revision",
        updatedAt: 1,
        ...(requester === "profile"
          ? { createdActor: { type: "human" as const, source: "profile" as const, id: person.id } }
          : {}),
      };
      replaceSessionEntrySync(target, entry);
      const saved = "Retained child result";
      expect(
        await appendSessionTranscriptReport(target, {
          kind: "custom",
          customTypes: ["openclaw.system-note"],
          selectReport: () => ({
            customType: "openclaw.system-note",
            content: saved,
            display: true,
          }),
        }),
      ).toMatchObject({ ok: true });
      const transcriptBefore = await loadSessionTranscriptEvents(target);
      const child = createSubagentRunRecord({
        runId: "missing-source-completion",
        childSessionKey: "agent:main:subagent:missing-source-child",
        requesterSessionKey: target.sessionKey,
        requesterAgentId: target.agentId,
        requesterStorePath: target.storePath,
        completionRequesterSessionId: entry.sessionId,
        completionRequesterLifecycleRevision: entry.lifecycleRevision,
        expectsCompletionMessage: true,
        spawnMode: "session",
        completionTarget: "parent",
        endedAt: Date.now(),
        completion: { required: true, resultText: saved },
        delivery: { status: "pending" },
        pauseReason: "sessions_yield",
        waitForMessage: true,
        requesterSettleWake: { status: "pending", attemptCount: 0 },
      });
      subagentRuns.set(child.runId, child);
      subagentRuns.retireCompletionAuthority(child);
      saveSubagentRegistryChangesToSqlite(subagentRuns, [child.runId]);
      try {
        const context = createContext();
        context.resolveGatewayContext = () => context;
        const restart = { context, signal: new AbortController().signal, log: { warn: vi.fn() } };
        for (const _ of [1, 2]) {
          const stores = await prepareRestartStores(restart, [target]);
          await prepareRestartCompletionCustody(restart, stores![0]!);
        }
        const settled = subagentRuns.get(child.runId);
        expect(subagentRuns.isCompletionAuthorityRetired(settled!)).toBe(true);
        expect(settled?.delivery?.status).toBe("discarded");
        expect(settled?.pauseReason).toBeUndefined();
        expect(settled?.waitForMessage).toBeUndefined();
        expect(settled?.requesterSettleWake).toBeUndefined();
        expect(settled?.suppressCompletionDelivery).toBe(true);
        expect(settled?.completion).toEqual(child.completion);
        const transcriptAfter = await loadSessionTranscriptEvents(target);
        expect(transcriptAfter).toEqual(expect.arrayContaining(transcriptBefore));
        expect(
          transcriptAfter.filter((event) => JSON.stringify(event).includes(MISSING_SOURCE_NOTICE)),
        ).toHaveLength(1);
      } finally {
        subagentRuns.delete(child.runId);
      }
    }),
);

it.each([
  { requester: "owner", scopes: [ADMIN_SCOPE], admin: true },
  { requester: "writer", scopes: [READ_SCOPE, WRITE_SCOPE], admin: false },
])(
  "wakes the parent once across two recoveries with the saved $requester requester's scopes",
  ({ scopes, admin }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      setRuntimeConfigSnapshot({});
      const profile = ensureProfileForEmail("restart-requester@example.test");
      const spawned = await createOperatorRecoveryFixture({
        stateDir,
        profileId: profile.id,
        context: createContext(),
        config: {},
        scopes,
        device: pairedOperator(),
        sessionKey: "agent:main:dashboard:settled-requester",
        sessionId: "settled-requester",
      });
      const requesterOperatorSource = captureQueuedOperatorRecoverySource(spawned.sourceAuthority);
      expect(requesterOperatorSource?.kind).toBe("gateway");
      const wokenAs = await deliverOwedNoticeAfterRestart({
        createdActor: { type: "human", source: "profile", id: profile.id },
        requesterOperatorSource,
        context: spawned.context,
      });
      expect(wokenAs?.profileId).toBe(profile.id);
      if (admin) {
        expect(wokenAs?.scopes).toContain(ADMIN_SCOPE);
      } else {
        expect(wokenAs?.scopes).toContain(WRITE_SCOPE);
        expect(wokenAs?.scopes).not.toContain(ADMIN_SCOPE);
      }
    }),
);

it("still refuses a requester whose device was revoked at every restart", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    setRuntimeConfigSnapshot({});
    const profile = ensureProfileForEmail("revoked-requester@example.test");
    const device = pairedOperator();
    const sessionKey = "agent:main:dashboard:revoked-requester";
    const spawned = await createOperatorRecoveryFixture({
      stateDir,
      profileId: profile.id,
      context: createContext(),
      config: {},
      scopes: [READ_SCOPE, WRITE_SCOPE],
      device,
      sessionKey,
      sessionId: "revoked-requester",
    });
    const requesterOperatorSource = captureQueuedOperatorRecoverySource(spawned.sourceAuthority);
    revokePairedDevice(stateDir, device);
    const target = {
      agentId: "main",
      physicalAgentId: "main",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    const child = createSubagentRunRecord({
      runId: "revoked-completion",
      childSessionKey: "agent:main:subagent:revoked-child",
      requesterSessionKey: sessionKey,
      requesterAgentId: "main",
      requesterStorePath: target.storePath,
      completionRequesterSessionId: "revoked-requester",
      expectsCompletionMessage: true,
      spawnMode: "session",
      completionTarget: "parent",
      endedAt: Date.now(),
      delivery: { status: "pending" },
      ...(requesterOperatorSource ? { requesterOperatorSource } : {}),
    });
    subagentRuns.set(child.runId, child);
    subagentRuns.retireCompletionAuthority(child);
    saveSubagentRegistryChangesToSqlite(subagentRuns, [child.runId]);
    try {
      const restart = {
        context: spawned.context,
        signal: new AbortController().signal,
        log: { warn: vi.fn() },
      };
      restart.context.resolveGatewayContext ??= () => restart.context;
      for (const _ of [1, 2]) {
        const stores = await prepareRestartStores(restart, [target]);
        await prepareRestartCompletionCustody(restart, stores![0]!);
      }
      expect(subagentRuns.isCompletionAuthorityRetired(child)).toBe(true);
      expect(subagentRuns.get(child.runId)?.delivery?.status).toBe("pending");
      expect(
        restart.log.warn.mock.calls.filter(([line]) =>
          String(line).includes("Restart completion recovery failed for revoked-completion"),
        ),
      ).toHaveLength(2);
    } finally {
      subagentRuns.delete(child.runId);
    }
  }));

it("recovers a sibling child when another child's saved requester is refused", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      physicalAgentId: "main",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    const sessionKey = "agent:main:dashboard:two-children";
    const profile = ensureProfileForEmail("sibling-requester@example.test");
    const spawned = await createOperatorRecoveryFixture({
      stateDir,
      profileId: profile.id,
      context: createContext(),
      config: {},
      scopes: [READ_SCOPE, WRITE_SCOPE],
      device: pairedOperator(),
      sessionKey,
      sessionId: "two-children",
    });
    const requesterOperatorSource = captureQueuedOperatorRecoverySource(spawned.sourceAuthority);
    expect(requesterOperatorSource?.kind).toBe("gateway");
    const entry = { sessionId: "two-children", lifecycleRevision: "rev", updatedAt: 1 };
    replaceSessionEntrySync({ ...target, sessionKey }, entry);
    const [refused, current] = (["refused", "current"] as const).map((name) =>
      createSubagentRunRecord({
        runId: `${name}-child`,
        childSessionKey: `agent:main:subagent:${name}`,
        requesterSessionKey: sessionKey,
        requesterAgentId: "main",
        requesterStorePath: target.storePath,
        completionRequesterSessionId: entry.sessionId,
        completionRequesterLifecycleRevision: entry.lifecycleRevision,
        expectsCompletionMessage: true,
        spawnMode: "session",
        completionTarget: "parent",
        endedAt: 1,
        delivery: { status: "pending" },
        requesterOperatorSource:
          name === "refused"
            ? { kind: "unavailable", reason: "no-source" }
            : requesterOperatorSource,
      }),
    );
    for (const child of [refused!, current!]) {
      subagentRuns.set(child.runId, child);
      subagentRuns.retireCompletionAuthority(child);
    }
    try {
      const context = spawned.context;
      const restart = { context, signal: new AbortController().signal, log: { warn: vi.fn() } };
      const stores = await prepareRestartStores(restart, [target]);
      context.resolveGatewayContext ??= () => context;
      const restore = operatorRecovery.restoreGatewayQueuedOperatorRecovery;
      using _ = vi
        .spyOn(operatorRecovery, "restoreGatewayQueuedOperatorRecovery")
        .mockImplementation(async (params) => {
          const admitted = await restore(params);
          subagentRuns.set(
            current!.runId,
            runGeneration.copySubagentRunRuntimeOwner(current!, {
              ...current!,
              cleanupHandled: false,
            }),
          );
          return admitted;
        });
      await prepareRestartCompletionCustody(restart, stores![0]!);
      const resident = subagentRuns.get(current!.runId)!;
      expect(resident).not.toBe(current);
      expect(getGatewayContextResolver(resident)?.()).toBe(context);
      expect(subagentRuns.isCompletionAuthorityRetired(refused!)).toBe(true);
      expect(subagentRuns.isCompletionAuthorityRetired(resident)).toBe(false);
      expect(restart.log.warn).toHaveBeenCalledWith(
        expect.stringContaining("Restart completion recovery failed for refused-child"),
      );
    } finally {
      subagentRuns.delete(refused!.runId);
      subagentRuns.delete(current!.runId);
    }
  }));

it("matches saved child results without rescanning every batch for each result", () =>
  withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      physicalAgentId: "main",
      storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
    };
    const sessionKey = "agent:main:dashboard:many-batches";
    const spawned = await createOperatorRecoveryFixture({
      stateDir,
      profileId: ensureProfileForEmail("many-batches@example.test").id,
      context: createContext(),
      config: {},
      scopes: [READ_SCOPE, WRITE_SCOPE],
      device: pairedOperator(),
      sessionKey,
      sessionId: "many-batches",
    });
    const requesterOperatorSource = captureQueuedOperatorRecoverySource(spawned.sourceAuthority);
    const entry = { sessionId: "many-batches", lifecycleRevision: "rev", updatedAt: 1 };
    replaceSessionEntrySync({ ...target, sessionKey }, entry);
    const batches = 12;
    const settled = Array.from({ length: 40 }, (_, index) => `settled-${index}`);
    const childKey = (runId: string) => `agent:main:subagent:${runId}`;
    const child = (runId: string, overrides: Partial<SubagentRunRecordOverrides>) =>
      createSubagentRunRecord({
        runId,
        childSessionKey: childKey(runId),
        requesterSessionKey: sessionKey,
        requesterAgentId: "main",
        requesterStorePath: target.storePath,
        completionRequesterSessionId: entry.sessionId,
        completionRequesterLifecycleRevision: entry.lifecycleRevision,
        expectsCompletionMessage: true,
        requesterOperatorSource,
        endedAt: 1,
        ...overrides,
      });
    let memberReads = 0;
    const waitingRun = (runId: string, rearmGeneration: number, batchRunIds: string[]) =>
      child(runId, {
        delivery: { status: "pending" },
        requesterSettleWake: {
          status: "pending",
          attemptCount: 0,
          rearmGeneration,
          batchRunIds: new Proxy(batchRunIds, {
            get(ids, property, receiver) {
              if (typeof property === "string" && /^\d+$/u.test(property)) {
                memberReads++;
              }
              return Reflect.get(ids, property, receiver);
            },
          }),
        },
      });
    const siblingIds = Array.from({ length: 40 }, (_, index) => `sibling-${index}`);
    const siblings = siblingIds.map((runId) => waitingRun(runId, 100, siblingIds));
    const waiting = Array.from({ length: batches }, (_, index) =>
      waitingRun(`waiting-${index}`, index + 1, [`waiting-${index}`, ...settled]),
    );
    const runs = [
      ...settled.map((runId) => child(runId, { delivery: { status: "delivered" } })),
      ...waiting,
      ...siblings,
    ];
    for (const run of runs) {
      subagentRuns.set(run.runId, run);
    }
    for (const run of [...waiting, ...siblings]) {
      subagentRuns.retireCompletionAuthority(run);
    }
    try {
      const context = spawned.context;
      context.resolveGatewayContext ??= () => context;
      const restart = { context, signal: new AbortController().signal, log: { warn: vi.fn() } };
      const custody = await prepareRestartCompletionCustody(restart, {
        target,
        entries: [{ sessionKey, entry }],
      });
      expect(restart.log.warn).not.toHaveBeenCalled();
      const input = (
        members: string,
        generation: number,
        source: string,
      ): SessionPendingInputRow => {
        const runId = buildRequesterSettleWakeIdentity({
          requesterSessionKey: sessionKey,
          requesterAgentId: "main",
          batchRunIds: members.split(","),
          rearmGeneration: generation,
        }).runId;
        return {
          seq: generation,
          input_id: `input-${generation}`,
          session_key: sessionKey,
          session_id: entry.sessionId,
          idempotency_key: `${runId}:user`,
          run_id: runId,
          request_hash: "request:hash",
          message_json: JSON.stringify({
            role: "user",
            content: "result",
            provenance: {
              kind: "inter_session",
              sourceTool: "subagent_settle",
              sourceSessionKey: childKey(source),
            },
          }),
          lifecycle_generation: "previous",
          state: "queued",
          accepted_at: 1,
          consumed_event_id: null,
          end_cause: null,
          origin_source_json: null,
        };
      };
      const owned = (index: number, source = `waiting-${index}`) =>
        custody.ownsInput(input(`waiting-${index}`, index + 1, source), "main");
      memberReads = 0;
      expect(waiting.map((_, index) => owned(index))).toEqual(waiting.map(() => true));
      expect(memberReads).toBeLessThanOrEqual(batches * (settled.length + 2));
      memberReads = 0;
      const shared = input(siblingIds.join(","), 100, siblingIds[0]!);
      expect(custody.ownsInput(shared, "main")).toBe(true);
      expect(memberReads).toBeLessThanOrEqual(siblingIds.length + 1);
      subagentRuns.retireCompletionAuthority(siblings[0]!);
      expect(custody.ownsInput(shared, "main")).toBe(true);
      expect(owned(1, "waiting-2")).toBe(false);

      const [, retired, removed, rearmed] = waiting;
      subagentRuns.retireCompletionAuthority(retired!);
      expect(owned(1)).toBe(false);
      subagentRuns.delete(removed!.runId);
      expect(owned(2)).toBe(false);
      expect(owned(3)).toBe(true);
      subagentRuns.set(
        rearmed!.runId,
        runGeneration.copySubagentRunRuntimeOwner(rearmed!, {
          ...rearmed!,
          requesterSettleWake: { ...rearmed!.requesterSettleWake!, rearmGeneration: 50 },
        }),
      );
      expect(owned(3)).toBe(false);
      expect(custody.ownsInput(input("waiting-3", 50, "waiting-3"), "main")).toBe(true);
    } finally {
      for (const run of runs) {
        subagentRuns.delete(run.runId);
      }
    }
  }));

it.for(["archived", "replaced", "reset"] as const)(
  "does not recover completion custody from a stale %s requester snapshot",
  (change) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({});
      const person = ensureGatewayOwnerProfile("Restart custody owner");
      const target = {
        agentId: "main",
        sessionKey: "agent:main:dashboard:retired-requester",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      };
      const entry: InternalSessionEntry = {
        sessionId: "original-requester",
        lifecycleRevision: "original-revision",
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: person.id },
      };
      replaceSessionEntrySync(target, {
        ...entry,
        ...(change === "archived"
          ? { archivedAt: 2 }
          : change === "replaced"
            ? { sessionId: "replacement-requester" }
            : { lifecycleRevision: "reset-revision" }),
      });
      const child = createSubagentRunRecord({
        runId: "retained-child-completion",
        childSessionKey: "agent:main:dashboard:retained-child",
        requesterSessionKey: target.sessionKey,
        requesterAgentId: target.agentId,
        requesterStorePath: target.storePath,
        completionRequesterSessionId: entry.sessionId,
        completionRequesterLifecycleRevision: entry.lifecycleRevision,
        expectsCompletionMessage: true,
        spawnMode: "session",
        completionTarget: "parent",
        endedAt: 1,
        delivery: { status: "pending" },
      });
      subagentRuns.set(child.runId, child);
      subagentRuns.retireCompletionAuthority(child);
      try {
        const warn = vi.fn();
        await prepareRestartCompletionCustody(
          {
            context: createContext(),
            signal: new AbortController().signal,
            log: { warn },
          },
          {
            target: { ...target, physicalAgentId: target.agentId },
            entries: [{ sessionKey: target.sessionKey, entry }],
          },
        );
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("Restart completion recovery failed"),
        );
        expect(subagentRuns.isCompletionAuthorityRetired(child)).toBe(true);
      } finally {
        subagentRuns.delete(child.runId);
      }
    }),
);

it.for([
  { stored: "token-a", marker: undefined, startup: "token-a", recovers: true },
  { stored: "token-a", marker: undefined, startup: "token-b", recovers: false },
  { stored: undefined, marker: undefined, startup: "token-b", recovers: false },
  { stored: "token-b", marker: "token-a", startup: "token-b", recovers: false },
  { stored: undefined, marker: undefined, startup: undefined, recovers: true },
] as const)(
  "recovers completion custody of work from scope $marker/$stored only at startup scope $startup",
  ({ stored, marker, startup, recovers }) =>
    withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
      setRuntimeConfigSnapshot({});
      const person = ensureGatewayOwnerProfile("Restart custody owner");
      const target = {
        agentId: "main",
        physicalAgentId: "main",
        storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      };
      const sessionKey = "agent:main:dashboard:scoped-requester";
      const spawned = await createOperatorRecoveryFixture({
        stateDir,
        profileId: person.id,
        context: createContext(),
        config: {},
        scopes: [ADMIN_SCOPE],
        device: pairedOperator(),
        sessionKey,
        sessionId: "scoped-requester",
      });
      const requesterOperatorSource = captureQueuedOperatorRecoverySource(spawned.sourceAuthority);
      expect(requesterOperatorSource?.kind).toBe("gateway");
      const entry: InternalSessionEntry = {
        sessionId: "scoped-requester",
        lifecycleRevision: "original-revision",
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: person.id },
      };
      replaceSessionEntrySync({ ...target, sessionKey }, entry);
      replaceSessionEntrySync(
        { ...target, sessionKey },
        {
          ...entry,
          ...(stored ? { lifecycleRestartScope: stored } : {}),
          ...(marker ? { resumeAfterRestart: { scope: marker } } : {}),
        },
      );
      const child = createSubagentRunRecord({
        runId: "scoped-completion",
        childSessionKey: "agent:main:subagent:scoped-child",
        requesterSessionKey: sessionKey,
        requesterAgentId: "main",
        requesterStorePath: target.storePath,
        completionRequesterSessionId: entry.sessionId,
        completionRequesterLifecycleRevision: entry.lifecycleRevision,
        expectsCompletionMessage: true,
        spawnMode: "session",
        completionTarget: "parent",
        requesterOperatorSource,
        endedAt: 1,
        delivery: { status: "pending" },
      });
      subagentRuns.set(child.runId, child);
      subagentRuns.retireCompletionAuthority(child);
      vi.stubEnv("OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE", startup);
      try {
        const params = {
          context: spawned.context,
          signal: new AbortController().signal,
          log: { warn: vi.fn() },
        };
        params.context.resolveGatewayContext = () => params.context;
        const stores = await prepareRestartStores(params, [target]);
        expect(stores?.[0]?.entries.map((row) => row.entry.lifecycleRestartScope)).toEqual([
          stored,
        ]);
        await prepareRestartCompletionCustody(params, stores![0]!);
        expect(params.log.warn).not.toHaveBeenCalled();
        expect(subagentRuns.isCompletionAuthorityRetired(child)).toBe(!recovers);
      } finally {
        subagentRuns.delete(child.runId);
      }
    }),
);
