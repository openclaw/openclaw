import { randomUUID } from "node:crypto";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { hasExecYieldWake } from "../agents/bash-tools.exec-notify.js";
import { getSubagentRunsForRequesterSession } from "../agents/subagents/registry/subagent-registry-memory.js";
import {
  resolveSessionYieldedRequesterRunId,
  resolveSessionYieldWait,
} from "../agents/subagents/registry/subagent-registry-read.js";
import {
  findRestartRetainedSubagentRun,
  settleRestartRetainedSubagentRun,
} from "../agents/subagents/registry/subagent-registry.js";
import { isYieldedSubagentRun } from "../agents/subagents/registry/subagent-run-liveness.js";
import { isVisibleSpawnedSession } from "../agents/subagents/spawn/subagent-capabilities.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import { applySessionEntryReplacements } from "../config/sessions/session-accessor.js";
import type { SessionEntryReplacementSnapshot } from "../config/sessions/session-accessor.types.js";
import { captureSessionQueuedInputsForRestart } from "../config/sessions/session-pending-input-history.js";
import { readQueuedWriterInputForYieldedSession } from "../config/sessions/session-pending-input-source.js";
import {
  acknowledgeRestartResumeMarker,
  reconcileInterruptedShellCalls,
  resolveInterruptedShellNoticeRoute,
} from "../config/sessions/session-restart-recovery.js";
import {
  createLiveRestartResumeMarker,
  isCompletedRequesterSettleTurn,
  isRestartResumeEntryOutOfScope,
  restartResumeMarkerMatchesRun,
  restartResumeSelectionOwnsRetainedRun,
  selectPendingRestartShellCalls,
  selectRestartResumeOperatorSource,
} from "../config/sessions/session-restart-resume-scope.js";
import {
  derivePersistedSessionLifecyclePatch,
  restartResumeSkipReason,
} from "../config/sessions/session-run-lifecycle-projection.js";
import { resolveSessionWorkStartBlock } from "../config/sessions/session-work-start.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import type { RestartResumeNotice } from "../infra/agent-run-registry.types.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { throwIfSettledRejected } from "../infra/error-graph-internal.js";
import { completeGatewayAgentRestartRecovery } from "../infra/gateway-boot-lifecycle.js";
import { retryAsync } from "../infra/retry.js";
import { classifyGatewayStorageFailure } from "../infra/sqlite-error-diagnostics.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../process/gateway-work-admission.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { chatRef } from "../sessions/chat-ref.js";
import { shouldWake } from "../sessions/owed.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { listAgentDatabaseAdmissionRefusals } from "../state/agent-database-admission.js";
import {
  waitForAgentInputAdmission,
  withAgentInputRecovery,
} from "../state/agent-database-preparation-context.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";
import { ADMIN_SCOPE } from "./operator-scopes.js";
import { continueSessionQueuedInputs } from "./queued-chat-inputs.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import {
  hasInterruptedCommittedRequesterSettleInput,
  prepareRestartCompletionCustody,
} from "./session-restart-resume-custody.js";
import {
  discoverRestartSessionStores,
  prepareRestartStores,
  resolveStartupRestartMarker,
  type PreparedRestartSession,
  type PreparedRestartStore,
  type RestartResumeParams,
  type RestartStoreTarget,
} from "./session-restart-resume-discovery.js";
import {
  acceptRestartResumeReceipt,
  recordRestartResumeFailure,
  recordUnreachableYieldFailure,
} from "./session-restart-resume-failure.js";
import { createRestartResumeSummary } from "./session-restart-resume-log.js";
import { buildGatewayRestartResumeText } from "./session-restart-resume-prompt.js";
import {
  selectLiveRestartResumeSessions,
  type SessionIdentity,
} from "./session-restart-resume-selection.js";
import { pauseInterruptedShellTurn } from "./session-restart-shell.js";
import { prepareSessionSystemTurnAuthority } from "./session-sharing-authorization-async.js";

type RestartCompletionCustody = Awaited<ReturnType<typeof prepareRestartCompletionCustody>>;

/** Snapshot only live owners after admission closes, before shutdown aborts them. */
export async function persistRunningSessionsForRestart(params: {
  cfg: OpenClawConfig;
  signal?: AbortSignal;
  collectNotice?: (notice: RestartResumeNotice) => void;
}): Promise<void> {
  const summary = createRestartResumeSummary("shutdown");
  const publish = () => summary.publish();
  params.signal?.addEventListener("abort", publish, { once: true });
  try {
    await persistRunningSessions(params, summary);
  } finally {
    params.signal?.removeEventListener("abort", publish);
    publish();
  }
}

async function persistRunningSessions(
  params: Parameters<typeof persistRunningSessionsForRestart>[0],
  summary: ReturnType<typeof createRestartResumeSummary>,
): Promise<void> {
  const assertCurrent = () => params.signal?.throwIfAborted();
  // Snapshot live owners before ancestry reads; persistence checks custody again before writing.
  assertCurrent();
  const sessions = await selectLiveRestartResumeSessions(params.cfg, summary);
  const selectors = new Map<string, { first: SessionIdentity; batch: SessionIdentity[] }>();
  for (const session of sessions.values()) {
    const key = JSON.stringify([session.agentId, session.storePath]);
    const group = selectors.get(key) ?? { first: session, batch: [] };
    group.batch.push(session);
    selectors.set(key, group);
  }
  // The replacement owner resolves each selector. Do not rediscover every store
  // before allowing the first marker write to commit.
  const writes = await Promise.allSettled(
    [...selectors.values()].map(async ({ first, batch }) => {
      assertCurrent();
      const selected = new Map(batch.map((session) => [session.sessionKey, session]));
      type SavedSession = {
        session: SessionIdentity;
        sessionKey: string;
        sessionId: string;
        marked?: true;
        notice?: RestartResumeNotice;
      };
      const replacement = {
        agentId: first.agentId,
        storePath: first.storePath,
        sessionKeys: batch.map((session) => session.sessionKey),
        requireWriteSuccess: true,
        assertCommitAllowed: assertCurrent,
        update: async (entries: SessionEntryReplacementSnapshot[]) => {
          const replacements: Array<{ sessionKey: string; entry: InternalSessionEntry }> = [];
          const preserve: SavedSession[] = [];
          for (const session of batch) {
            summary.record(session.agentId, session.sessionKey, "session-missing");
          }
          for (const { sessionKey, entry } of entries) {
            assertCurrent();
            const session = selected.get(sessionKey);
            if (!session) {
              continue;
            }
            const directChat =
              session.directChat === true && isVisibleSpawnedSession(sessionKey, { entry });
            const ownerSkip = restartResumeSkipReason(sessionKey, entry, directChat);
            const skip =
              (ownerSkip === "subagent" && (session.parked || session.liveChild)
                ? undefined
                : ownerSkip) ??
              (session.sessionId && session.sessionId !== entry.sessionId
                ? "session-changed"
                : session.parked && !resolveSessionYieldWait(sessionKey, entry, session.agentId)
                  ? "session-changed"
                  : undefined);
            summary.record(session.agentId, sessionKey, skip ?? "persistence-incomplete");
            if (skip) {
              continue;
            }
            const savedSession = { session, sessionKey, sessionId: entry.sessionId };
            const completedSettleWait =
              session.parked &&
              !session.interruptedOperation &&
              !session.sourceRunId &&
              isCompletedRequesterSettleTurn(entry);
            if (!session.needsResume || completedSettleWait) {
              preserve.push(savedSession);
              summary.record(
                session.agentId,
                sessionKey,
                session.scheduledAutomation ? "automation-owned" : "reply-completed",
              );
              continue;
            }
            // Preparing a child completion can clear endedAt before its own lifecycle starts.
            // The retained lifecycle still belongs to the earlier requester in that interval.
            const retainedRequesterRunId = session.completionInput
              ? entry.lifecycleRunId
              : resolveSessionYieldedRequesterRunId(entry);
            const ownsCurrentRequester =
              restartResumeSelectionOwnsRetainedRun(session, retainedRequesterRunId) ||
              (session.interruptedOperation &&
                (!session.completionInput ||
                  (retainedRequesterRunId &&
                    findSessionControllerOperationByRunId(retainedRequesterRunId) ===
                      session.interruptedOperation)));
            const recoverRetainedRequester = retainedRequesterRunId && !ownsCurrentRequester;
            // A watched steer can yield while the child retains its original completion
            // requester. Only the root's exact saved marker may recover that later yield.
            const marker = createLiveRestartResumeMarker(entry, {
              sourceRunId: recoverRetainedRequester
                ? entry.resumeAfterRestart?.sourceRunId
                : session.sourceRunId,
              ...(directChat ? { directChat: true } : {}),
              operatorSource: recoverRetainedRequester
                ? { kind: "unavailable", reason: "no-source" }
                : session.operatorSource,
            });
            replacements.push({ sessionKey, entry: { ...entry, resumeAfterRestart: marker } });
            // The callback belongs to the uniquely selected live run, never to a stored route.
            const notice =
              params.collectNotice &&
              session.sourceRunId &&
              restartResumeMarkerMatchesRun(marker, session.sourceRunId) &&
              selectRestartResumeOperatorSource(entry, marker).kind !== "unavailable"
                ? getAgentRunContext(session.sourceRunId)?.onRestartResumeSaved
                : undefined;
            preserve.push({ ...savedSession, marked: true, notice });
          }
          const queued = preserve.length
            ? await captureSessionQueuedInputsForRestart(first, preserve)
            : undefined;
          return { result: { sessions: preserve, queued }, replacements };
        },
      };
      const saved = await retryAsync(
        () => {
          assertCurrent();
          return applySessionEntryReplacements(replacement);
        },
        {
          attempts: 2,
          shouldRetry: (error) =>
            !params.signal?.aborted && classifyGatewayStorageFailure(error) === "SQLITE_BUSY",
          sleep: (ms) => sleepWithAbort(ms, params.signal, { ref: false }),
        },
      );
      saved.queued?.preserve();
      for (const { session, marked, notice } of saved.sessions) {
        if (marked) {
          summary.record(session.agentId, session.sessionKey, "marked");
        }
        if (notice) {
          params.collectNotice?.(notice);
        }
      }
    }),
  );
  throwIfSettledRejected(writes, "Restart marker persistence failed");
}

// Initial discovery and deferred preparation share one operation per physical agent.
// Completed agents must not rescan newly admitted inputs as orphans.
const restartRecovery = new WeakMap<
  object,
  {
    ready: Deferred;
    agents: Map<string, Promise<void>>;
  }
>();
function getRestartRecovery(context: GatewayRequestContext) {
  const owner = context.agentDatabaseStartup ?? context;
  let recovery = restartRecovery.get(owner);
  if (!recovery) {
    recovery = { ready: createDeferredCore(), agents: new Map() };
    restartRecovery.set(owner, recovery);
  }
  return recovery;
}

function resumePreparedRestartStores(
  params: RestartResumeParams,
  agentId: string,
  prepared: PreparedRestartStore[],
  deferred: Map<string, () => Promise<void>>,
): Promise<void> {
  const recovery = getRestartRecovery(params.context);
  let work = recovery.agents.get(agentId);
  if (!work) {
    work = Promise.resolve().then(() =>
      withAgentInputRecovery(params.context.agentDatabaseStartup, agentId, async () => {
        const previousAdmission = new Map<string, PreparedRestartSession>();
        const previousCustody = new Map<string, () => Promise<RestartCompletionCustody>>();
        let background = Promise.resolve();
        const stores = prepared.map((store) => {
          const predecessors = new Map<string, PreparedRestartSession>();
          for (const [key, session] of store.sessions) {
            const previous = previousAdmission.get(key);
            if (previous) {
              predecessors.set(key, previous);
            }
            previousAdmission.set(key, session);
          }
          const drained = createDeferredCore();
          const run = resumeRestartStore(
            params,
            store,
            deferred,
            { turn: background, drained },
            predecessors,
            previousCustody,
          );
          background = drained.promise;
          return run;
        });
        const results = await Promise.allSettled(stores);
        throwIfSettledRejected(results, "Restart store recovery failed");
        const completed = results.every((result) => result.status === "fulfilled" && result.value);
        const through = prepared[0]?.windows?.at(-1)?.endedAt;
        if (completed && through !== undefined) {
          params.signal.throwIfAborted();
          await completeGatewayAgentRestartRecovery(agentId, through, prepared[0]?.target.env);
        }
      }),
    );
    recovery.agents.set(agentId, work);
  }
  return work;
}

/** Capture data during preparation; admit it only after the native borrow and startup prerequisites. */
export async function prepareAgentRestartRecovery(
  params: RestartResumeParams & {
    agentId: string;
    env: NodeJS.ProcessEnv;
    assertCurrent: () => void;
  },
) {
  const targets = (await discoverRestartSessionStores(params, params.env)).filter(
    (target) => target.physicalAgentId === params.agentId,
  );
  params.assertCurrent();
  const prepared = await prepareRestartStores(params, targets);
  params.assertCurrent();
  // Empty stores need the startup recovery barrier only to acknowledge pending crash windows.
  if (
    !prepared?.some(
      (store) => store.entries.length || store.orphaned.length || store.windows?.length,
    )
  ) {
    return undefined;
  }
  return createPreparedRestartRecovery(params, params.agentId, prepared);
}

function createPreparedRestartRecovery(
  { context, signal, log }: RestartResumeParams,
  agentId: string,
  prepared: PreparedRestartStore[],
) {
  const sessions = new Map<string, Promise<void>>();
  const deferred = new Map<string, () => Promise<void>>();
  for (const store of prepared) {
    for (const [key, { ready }] of store.sessions) {
      const earlier = sessions.get(key);
      sessions.set(
        key,
        earlier ? Promise.all([earlier, ready.promise]).then(() => {}) : ready.promise,
      );
    }
  }
  const ready = getRestartRecovery(context).ready.promise;
  return {
    sessions,
    deferred,
    prioritize: (sessionKey: string) => {
      for (const store of prepared) {
        store.sessions.get(sessionKey)?.requested.resolve();
      }
    },
    run: async () => {
      await racePromiseWithAbortSignal(ready, signal);
      await runWithGatewayIndependentRootWorkAdmission(
        () =>
          withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, async () => {
            signal.throwIfAborted();
            await resumePreparedRestartStores(
              { context, signal, log },
              agentId,
              prepared,
              deferred,
            );
          }),
        "startup:agent-session-resume",
        signal,
      );
    },
  };
}

/** Recover markers and unfinished predecessor runs without reviving older orphans. */
export async function resumeMarkedSessions(
  params: RestartResumeParams & { onPrepared?: () => void | Promise<void> },
): Promise<void> {
  const owner = params.context.agentDatabaseStartup;
  const recovery = getRestartRecovery(params.context);
  const prepared = new Map<string, PreparedRestartStore[]>();
  const byAgent = new Map<string, RestartStoreTarget[]>();
  try {
    const targets = await discoverRestartSessionStores(params);
    for (const refusal of listAgentDatabaseAdmissionRefusals()) {
      params.log.warn(
        `Agent ${refusal.agentId} resume deferred: agent database unavailable (${refusal.code})`,
      );
    }
    for (const target of targets) {
      const stores = byAgent.get(target.physicalAgentId) ?? [];
      stores.push(target);
      byAgent.set(target.physicalAgentId, stores);
    }
    for (const [agentId, stores] of byAgent) {
      params.signal.throwIfAborted();
      if (!recovery.agents.has(agentId) && !owner?.isAgentInputRecoveryPending(agentId)) {
        const batch = await prepareRestartStores(params, stores);
        if (batch) {
          prepared.set(agentId, batch);
        }
      }
    }
  } finally {
    // The startup observer reaches here only after deletion and subagent restoration.
    recovery.ready.resolve();
  }
  const pending = [...prepared].map(([agentId, stores]) => {
    const work = createPreparedRestartRecovery(params, agentId, stores);
    const completion = createDeferredCore();
    owner?.registerInputRecovery(agentId, {
      sessions: work.sessions,
      prioritize: work.prioritize,
      deferred: work.deferred,
      completion: completion.promise,
    });
    return () => work.run().finally(completion.resolve);
  });
  // Discovery installs per-session waits before reconnecting turns can reach admission.
  if (owner) {
    await params.onPrepared?.();
  }
  throwIfSettledRejected(
    await Promise.allSettled(pending.map((run) => run())),
    "Restart recovery failed",
  );
  if (!owner) {
    await params.onPrepared?.();
  }
  for (const agentId of byAgent.keys()) {
    await owner?.waitForAgentPreparation(agentId, { signal: params.signal, forInput: true });
  }
  for (const work of recovery.agents.values()) {
    await work;
  }
}

async function resumeRestartStore(
  { context, signal, log }: RestartResumeParams,
  { target, entries, orphaned, outOfScope, windows, sessions }: PreparedRestartStore,
  deferred: Map<string, () => Promise<void>>,
  background: { turn: Promise<void>; drained: Deferred },
  predecessors: ReadonlyMap<string, PreparedRestartSession>,
  previousCustody: Map<string, () => Promise<RestartCompletionCustody>>,
): Promise<boolean> {
  let completed = true;
  const summary = createRestartResumeSummary("startup");
  const entriesByKey = new Map(entries.map((row) => [row.sessionKey, row.entry]));
  const queuedByKey = new Map(orphaned.map((row) => [row.sessionKey, row]));
  const ended = new Set(outOfScope);
  for (const { sessionKey } of entries) {
    summary.record(
      parseAgentSessionKey(sessionKey)?.agentId ?? target.agentId,
      sessionKey,
      "resume-incomplete",
    );
  }
  try {
    const custodies = new Map<string, Promise<RestartCompletionCustody>>();
    const prepareCustody = (sessionKey: string) => {
      let custody = custodies.get(sessionKey);
      if (!custody) {
        const previous = predecessors.get(sessionKey);
        previous?.requested.resolve();
        custody = Promise.resolve(previous?.ready.promise).then(() => {
          const entry = entriesByKey.get(sessionKey);
          return prepareRestartCompletionCustody(
            { context, signal, log },
            { target, entries: entry ? [{ sessionKey, entry }] : [] },
          );
        });
        custodies.set(sessionKey, custody);
      }
      return custody;
    };
    const earlierCustody = new Map(previousCustody);
    for (const sessionKey of entriesByKey.keys()) {
      previousCustody.set(sessionKey, () => prepareCustody(sessionKey));
    }
    const resumeEntry = async (
      sessionKey: string,
      snapshotEntry: InternalSessionEntry,
      { assertCurrent: assertRecoveryCurrent, ownsInput }: RestartCompletionCustody,
    ) => {
      const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? target.agentId;
      let authority: Awaited<ReturnType<typeof prepareSessionSystemTurnAuthority>> | undefined;
      let requesterSignal: AbortSignal | undefined;
      let skipReason = "session-missing";
      try {
        await waitForAgentInputAdmission(agentId, {
          sessionKey,
          storePath: target.storePath,
          env: target.env,
          signal,
          owner: context.agentDatabaseStartup,
        });
        const resumed = await applySessionEntryReplacements<
          | {
              entry: InternalSessionEntry;
              marker: NonNullable<InternalSessionEntry["resumeAfterRestart"]>;
              parked: ReturnType<typeof resolveSessionYieldWait>;
              skip: ReturnType<typeof restartResumeSkipReason>;
              childResume: boolean;
            }
          | undefined
        >({
          ...target,
          sessionKeys: [sessionKey],
          assertCommitAllowed: assertRecoveryCurrent,
          requireWriteSuccess: true,
          update: async (current) => {
            const selected = current.find((row) => row.sessionKey === sessionKey)?.entry;
            if (!selected) {
              return { result: undefined };
            }
            const skip = restartResumeSkipReason(sessionKey, selected);
            let parked = resolveSessionYieldWait(sessionKey, selected, agentId);
            if (!parked && !skip && selected.lifecycleRunId) {
              const queued = await readQueuedWriterInputForYieldedSession(
                { ...target, agentId, sessionKey },
                selected,
              );
              if (queued && ownsInput(queued, agentId, selected.lifecycleRunId)) {
                parked = "waiting";
              }
            }
            if (
              parked === "unreachable" &&
              !skip &&
              (hasExecYieldWake({ sessionKey, agentId }) ||
                (await shouldWake(chatRef({ agentId, storePath: target.storePath, sessionKey }))))
            ) {
              parked = "waiting";
            }
            if (
              parked === "unreachable" &&
              (!skip ||
                (skip === "subagent" &&
                  selected.resumeAfterRestart !== undefined &&
                  !isRestartResumeEntryOutOfScope(selected) &&
                  restartResumeMarkerMatchesRun(
                    selected.resumeAfterRestart,
                    selected.lifecycleRunId,
                  )))
            ) {
              parked = "resume";
            }
            if (
              parked &&
              (await hasInterruptedCommittedRequesterSettleInput(
                { ...target, agentId, sessionKey, sessionId: selected.sessionId },
                selected,
              ))
            ) {
              parked = undefined;
            }
            const sameRun = selected.lifecycleRunId === snapshotEntry.lifecycleRunId;
            const resolved = resolveStartupRestartMarker(selected, sameRun, {
              parked,
              skip,
              // The restart-loop breaker is the resume budget: a run that keeps crashing the
              // Gateway settles instead of resuming again. Slower loops are not bounded.
              windows: context.restartLoopBreakerTripped ? undefined : windows,
              retained:
                skip === "subagent" ? findRestartRetainedSubagentRun(sessionKey) : undefined,
            });
            const { orphanedRun, marker, reason } = resolved;
            const childResume =
              skip === "subagent" && Boolean(parked || selected.resumeAfterRestart || orphanedRun);
            skipReason = reason ?? skipReason;
            const entry = {
              ...selected,
              // Keep durable custody until the new turn accepts, including another
              // restart while its workspace is still being prepared.
              resumeAfterRestart:
                (!parked || parked === "resume") && (!skip || childResume) ? marker : undefined,
              mainRestartRecovery: undefined,
              ...(orphanedRun
                ? derivePersistedSessionLifecyclePatch({
                    entry: selected,
                    currentLifecycleGeneration: getAgentEventLifecycleGeneration(),
                    event: {
                      runId: orphanedRun,
                      ts: Date.now(),
                      data: { phase: "end", aborted: true, stopReason: "restart" },
                    },
                  })
                : {}),
            };
            return {
              result: marker ? { entry, marker, parked, skip, childResume } : undefined,
              replacements:
                orphanedRun ||
                selected.mainRestartRecovery ||
                entry.resumeAfterRestart !== selected.resumeAfterRestart
                  ? [{ sessionKey, entry }]
                  : undefined,
            };
          },
        });
        if (!resumed) {
          if (skipReason === "scope-changed") {
            ended.add(sessionKey);
          }
          summary.record(agentId, sessionKey, skipReason);
          if (skipReason === "scope-changed" || skipReason === "orphaned-run-interrupted") {
            await settleRestartRetainedSubagentRun(sessionKey);
          }
          return;
        }
        const { entry, marker, parked, skip, childResume } = resumed;
        const pendingShell = selectPendingRestartShellCalls(entry, marker);
        let admissionStage = "principal";
        if (skip && !childResume) {
          summary.record(agentId, sessionKey, skip);
          log.warn(
            `Skipped restart resume for ${sessionKey}: session is archived or has another execution owner`,
          );
          return;
        }
        if (parked === "unreachable") {
          await recordUnreachableYieldFailure({ sessionKey, agentId, entry, signal });
          summary.record(agentId, sessionKey, "yield-source-unavailable");
        } else if (parked === "waiting") {
          // The registry retains the wait; a new requester message owns fresh admission.
          summary.record(agentId, sessionKey, "parked");
          log.warn(
            `Parked restart resume (yield-waiting): ${truncateUtf16Safe(JSON.stringify({ agentId, sessionKey }), 1024)}`,
          );
        } else {
          let failed = false;
          let replacement: Promise<unknown> | undefined;
          try {
            const memoryImport = marker.memoryImport;
            const requiredQueuedStartScope = memoryImport ? "operator.write" : undefined;
            authority = await prepareSessionSystemTurnAuthority({
              context,
              ...target,
              agentId,
              sessionKey,
              sessionId: entry.sessionId,
              preserveRecordedSource: true,
              operatorSource: selectRestartResumeOperatorSource(entry, marker),
              requiredQueuedStartScope,
              assertCurrent: () => signal.throwIfAborted(),
            });
            requesterSignal = authority?.authority.signal;
            admissionStage = "target";
            const captured = await captureSessionEventTargetForHost(agentId, sessionKey, {
              operatorAuthority: authority?.authority,
              requiredQueuedStartScope,
              assertCurrent: () => signal.throwIfAborted(),
            });
            if (captured.sessionId !== entry.sessionId) {
              throw new Error("Session changed before restart resume admission");
            }
            if (entry.pendingWorktree || entry.pendingProjectGitUrl !== undefined) {
              admissionStage = "workspace";
              const blocked = resolveSessionWorkStartBlock(sessionKey, entry, {
                allowPendingWorkspace: true,
              });
              if (blocked) {
                throw blocked;
              }
              const { prepareSessionWorkspaceForRun } =
                await import("./server-methods/session-create-project.js");
              // The previous turn's readiness scope died with the process. The
              // workspace owner rejoins preparation and publishes the ready binding.
              await prepareSessionWorkspaceForRun({
                entry,
                cfg: context.getRuntimeConfig(),
                agentId,
                sessionKey,
                storePath: target.storePath,
                context,
                signal,
                runId: randomUUID(),
                assertCurrent: assertRecoveryCurrent,
                runSetupScript: authority?.authority.scopes.includes(ADMIN_SCOPE) === true,
              });
            }
            admissionStage = "shell-recovery";
            const checked =
              pendingShell &&
              (await reconcileInterruptedShellCalls({
                target: { ...target, agentId, sessionKey },
                entry,
                marker,
                assertCurrent: () => {
                  assertRecoveryCurrent();
                  requesterSignal?.throwIfAborted();
                },
              }));
            const unresolved = checked?.pendingShellCalls;
            const originalRoute =
              unresolved && resolveInterruptedShellNoticeRoute(unresolved, marker);
            admissionStage = "session-event";
            const receipt = withPluginRuntimeGatewayContextResolver(
              context.resolveGatewayContext,
              () =>
                enqueueSessionEventForHost(
                  buildGatewayRestartResumeText(marker.sourceRunId, Boolean(unresolved)),
                  {
                    agentId,
                    sessionKey,
                    source: "restart",
                    sourceRunId: marker.sourceRunId,
                    memoryImport,
                    assertAcceptanceCurrent: memoryImport ? authority?.assertCurrent : undefined,
                    expectedTarget: captured,
                    abortSignal: signal,
                    // A session's latest destination cannot receive the interrupted requester's result.
                    ...(unresolved &&
                      !memoryImport &&
                      (originalRoute
                        ? {
                            restartReplyToId: originalRoute.replyToId,
                            deliveryContext: {
                              channel: originalRoute.channel,
                              to: originalRoute.to,
                              accountId: originalRoute.accountId,
                              threadId: originalRoute.threadId,
                            },
                          }
                        : { deliver: false })),
                    ...(memoryImport && {
                      deliver: false as const,
                      deliveryContext: { channel: INTERNAL_MESSAGE_CHANNEL, to: sessionKey },
                    }),
                  },
                ),
            );
            const accepted = acceptRestartResumeReceipt(receipt, sessionKey, authority, log);
            authority = undefined;
            await accepted;
            replacement = memoryImport ? receipt.settled : undefined;
            summary.record(agentId, sessionKey, "resumed");
          } catch (error) {
            signal.throwIfAborted();
            if (admissionStage === "shell-recovery") {
              // Keep custody when the receipt check fails. Independent queued inputs still drain below.
              throw error;
            }
            // A failed admission still owns its diagnostic. An unavailable requester or
            // workspace must not cause a fallback send outside the local transcript.
            if (pendingShell) {
              await pauseInterruptedShellTurn({
                target: { ...target, agentId, sessionKey },
                entry,
                marker,
                assertCurrent: () => {
                  assertRecoveryCurrent();
                  requesterSignal?.throwIfAborted();
                },
                transcriptOnly: admissionStage !== "session-event",
              });
            }
            failed = true;
            await recordRestartResumeFailure({
              target: { ...target, agentId, sessionKey },
              entry,
              runId:
                snapshotEntry.activeWriterRunId ??
                snapshotEntry.lifecycleRunId ??
                marker.sourceRunId,
              admissionStage,
              error,
              signal,
              log,
            });
            summary.record(agentId, sessionKey, "admission-failed");
          }
          const acknowledge = () =>
            acknowledgeRestartResumeMarker(
              { ...target, agentId, sessionKey },
              entry,
              marker,
              assertRecoveryCurrent,
              failed,
            );
          if (replacement) {
            void replacement
              .then(acknowledge)
              .catch((error: unknown) =>
                log.warn(`Could not settle restart recovery for ${sessionKey}: ${String(error)}`),
              );
          } else {
            await acknowledge();
          }
          if (failed) {
            await settleRestartRetainedSubagentRun(sessionKey);
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        completed = false;
        log.warn(`Skipped restart resume for ${sessionKey}: ${String(error)}`);
      } finally {
        authority?.release();
      }
    };
    const replayQueuedInputs = async (
      session: PreparedRestartStore["orphaned"][number],
      { ownsInput }: RestartCompletionCustody,
    ) => {
      const agentId = parseAgentSessionKey(session.sessionKey)?.agentId ?? target.agentId;
      // Input queued behind work from another restart resume scope ended with it.
      const endCause = ended.has(session.sessionKey) ? "restart-unrecoverable" : undefined;
      try {
        const remaining = await continueSessionQueuedInputs(
          context,
          { ...target, ...session, agentId },
          {
            signal,
            assertCurrent: () => signal.throwIfAborted(),
            endCause,
            ownsInput: (row) => ownsInput(row, agentId),
          },
        );
        if (remaining) {
          completed = false;
          deferred.set(session.sessionKey, async () => {
            await withAgentInputRecovery(
              context.agentDatabaseStartup,
              target.physicalAgentId,
              remaining.resume,
            );
            deferred.delete(session.sessionKey);
          });
        }
      } catch (error) {
        signal.throwIfAborted();
        completed = false;
        log.warn(`Skipped queued input recovery for ${session.sessionKey}: ${String(error)}`);
      }
    };
    const executing = new Map<string, Promise<void>>();
    let acceptingRequests = true;
    const startSession = (sessionKey: string) => {
      let work = executing.get(sessionKey);
      if (!work) {
        work = Promise.resolve()
          .then(async () => {
            signal.throwIfAborted();
            const custody = await prepareCustody(sessionKey);
            const entry = entriesByKey.get(sessionKey);
            if (entry) {
              const related = new Set([sessionKey]);
              for (const requester of related) {
                for (const child of getSubagentRunsForRequesterSession(requester)) {
                  if (
                    child.requesterSettleWake?.requesterYieldBatch &&
                    !child.collect &&
                    isYieldedSubagentRun(child)
                  ) {
                    related.add(child.childSessionKey);
                  }
                }
              }
              for (const key of related) {
                if (key === sessionKey) {
                  continue;
                }
                if (entriesByKey.has(key)) {
                  await prepareCustody(key);
                } else {
                  await earlierCustody.get(key)?.();
                }
              }
              await resumeEntry(sessionKey, entry, custody);
            }
            const queued = queuedByKey.get(sessionKey);
            if (queued) {
              await replayQueuedInputs(queued, custody);
            }
          })
          .finally(() => sessions.get(sessionKey)?.ready.resolve());
        executing.set(sessionKey, work);
      }
      return work;
    };
    for (const [sessionKey, { requested }] of sessions) {
      void requested.promise
        .then(async () => {
          if (!acceptingRequests || signal.aborted || executing.has(sessionKey)) {
            return;
          }
          await startSession(sessionKey);
        })
        .catch(() => {});
    }
    try {
      await background.turn;
      for (const sessionKey of sessions.keys()) {
        if (!executing.has(sessionKey)) {
          await startSession(sessionKey);
        }
      }
    } finally {
      acceptingRequests = false;
      background.drained.resolve();
      throwIfSettledRejected(
        await Promise.allSettled(executing.values()),
        "Restart session recovery failed",
      );
    }
    summary.publish();
    // Admit restart inputs before recovered completion notices can start a turn.
    for (const custody of custodies.values()) {
      (await custody).resume();
    }
  } finally {
    background.drained.resolve();
    for (const { ready } of sessions.values()) {
      ready.resolve();
    }
    summary.publish();
  }
  return completed;
}
