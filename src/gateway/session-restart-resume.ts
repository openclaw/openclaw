import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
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
import { completionRequiresMessageToolDelivery } from "../auto-reply/reply/completion-delivery-policy.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import { applySessionEntryReplacements } from "../config/sessions/session-accessor.js";
import type { SessionEntryReplacementSnapshot } from "../config/sessions/session-accessor.types.js";
import { captureSessionQueuedInputsForRestart } from "../config/sessions/session-pending-input-history.js";
import {
  readQueuedWriterInputForYieldedSession,
  readUnreadSubagentTask,
} from "../config/sessions/session-pending-input-source.js";
import { listOrphanedSessionPendingInputTargets } from "../config/sessions/session-pending-input-withdrawal.js";
import {
  acknowledgeRestartResumeMarker,
  type RestartStopSelection,
  isSameRestartTurn,
  isRestartRecoveryPending,
  reconcileInterruptedShellCalls,
  resolveInterruptedShellNoticeRoute,
} from "../config/sessions/session-restart-recovery.js";
import {
  createLiveRestartResumeMarker,
  isCompletedRestartResumeSelection,
  isRestartResumeEntryOutOfScope,
  restartTurnRunId,
  restartResumeMarkerMatchesRun,
  restartResumeSelectionOwnsRetainedRun,
  selectPendingRestartShellCalls,
  selectRestartResumeOperatorSource,
} from "../config/sessions/session-restart-resume-scope.js";
import {
  derivePersistedSessionLifecyclePatch,
  restartResumeSkipReason,
} from "../config/sessions/session-run-lifecycle-projection.js";
import { findTranscriptEvent } from "../config/sessions/session-transcript-match.js";
import { resolveSessionWorkStartBlock } from "../config/sessions/session-work-start.js";
import { matchesSessionTranscriptRef } from "../config/sessions/transcript-store-identity.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { getAgentEventLifecycleGeneration } from "../infra/agent-events.js";
import {
  getAgentRunContext,
  hasAgentRunContextExecutionOwner,
} from "../infra/agent-run-registry.js";
import type { RestartResumeNotice } from "../infra/agent-run-registry.types.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { throwIfSettledRejected } from "../infra/error-graph-internal.js";
import { completeGatewayAgentRestartRecovery } from "../infra/gateway-boot-lifecycle.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { retryAsync } from "../infra/retry.js";
import { classifyGatewayStorageFailure } from "../infra/sqlite-error-diagnostics.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../process/gateway-work-admission.js";
import { isCronSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { chatRef } from "../sessions/chat-ref.js";
import { shouldWake } from "../sessions/owed.js";
import { resolveSendPolicy } from "../sessions/send-policy.js";
import { findSessionControllerOperationByRunId } from "../sessions/session-controller.queries.js";
import {
  registerWaitingRestartTurn,
  type RestartQueueClear,
} from "../sessions/session-restart-waiting-turns.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { listAgentDatabaseAdmissionRefusals } from "../state/agent-database-admission.js";
import {
  waitForAgentInputAdmission,
  withAgentInputRecovery,
} from "../state/agent-database-preparation-context.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel.js";
import { continueSessionQueuedInputs } from "./queued-chat-inputs.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import {
  createRestartAdmissionQueue,
  type RestartAdmissionQueue,
} from "./session-restart-resume-admission-queue.js";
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
  resolveRestartSelectionForWrite,
  selectLiveRestartResumeSessions,
  type SessionIdentity,
} from "./session-restart-resume-selection.js";
import { settleRestartStoreMetadata } from "./session-restart-resume-settlement.js";
import { settleInterruptedSends } from "./session-restart-sends.js";
import { pauseInterruptedShellTurn } from "./session-restart-shell.js";
import { prepareSessionSystemTurnAuthority } from "./session-sharing-authorization-async.js";

type RestartCompletionCustody = Awaited<ReturnType<typeof prepareRestartCompletionCustody>>;
type RestartCustodyPreparation = {
  prepare: () => Promise<RestartCompletionCustody>;
  resume: () => Promise<void>;
  sharedBy: Set<() => boolean>;
  predecessor?: PreparedRestartSession;
  metadataSettlement: Promise<ReadonlySet<string>>;
};

function prioritizeRestartSession(session: PreparedRestartSession | undefined) {
  if (session && !session.requested) {
    session.requested = true;
    for (const predecessor of session.predecessors ?? []) {
      prioritizeRestartSession(predecessor);
    }
  }
}

function hasHumanRestartRequester(sessionKey: string, entry: InternalSessionEntry | undefined) {
  if (
    !entry ||
    isCronSessionKey(sessionKey) ||
    restartResumeSkipReason(sessionKey, entry) === "subagent" ||
    entry.resumeAfterRestart?.memoryImport
  ) {
    return false;
  }
  const marker = entry.resumeAfterRestart;
  const source = marker?.operatorSource ?? marker?.admittedSource;
  const ingress = source?.kind === "gateway" ? source.snapshot?.sourceIngress : undefined;
  return (
    marker?.directChat === true ||
    source?.kind === "channel" ||
    source?.kind === "channel-owner" ||
    ingress === "control-ui" ||
    ingress === "principal"
  );
}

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
  assertCurrent();
  const sessions = await selectLiveRestartResumeSessions(params.cfg, summary);
  const selectors = new Map<string, { first: SessionIdentity; batch: SessionIdentity[] }>();
  for (const session of sessions.values()) {
    const key = JSON.stringify([session.agentId, session.storePath]);
    const group = selectors.get(key) ?? { first: session, batch: [] };
    group.batch.push(session);
    selectors.set(key, group);
  }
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
            const snapshot = selected.get(sessionKey);
            if (!snapshot) {
              continue;
            }
            const session = resolveRestartSelectionForWrite(snapshot, entry);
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
            if (!session.needsResume || isCompletedRestartResumeSelection(entry, session)) {
              preserve.push(savedSession);
              summary.record(
                session.agentId,
                sessionKey,
                session.scheduledAutomation ? "automation-owned" : "reply-completed",
              );
              continue;
            }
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
            const marker = createLiveRestartResumeMarker(entry, {
              stagedWriter: Boolean(
                (session.interruptedOperation || session.liveChild) && !recoverRetainedRequester,
              ),
              sourceRunId: recoverRetainedRequester
                ? entry.resumeAfterRestart?.sourceRunId
                : session.sourceRunId,
              traceparent: recoverRetainedRequester ? undefined : session.traceparent,
              ...(directChat ? { directChat: true } : {}),
              operatorSource: recoverRetainedRequester
                ? { kind: "unavailable", reason: "no-source" }
                : session.operatorSource,
              sourcePolicy: recoverRetainedRequester ? undefined : session.sourcePolicy,
            });
            replacements.push({ sessionKey, entry: { ...entry, resumeAfterRestart: marker } });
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

const restartRecovery = new WeakMap<
  object,
  {
    ready: Deferred;
    agents: Map<string, Promise<void>>;
    admissions: RestartAdmissionQueue;
  }
>();
function getRestartRecovery(context: GatewayRequestContext) {
  const owner = context.agentDatabaseStartup ?? context;
  let recovery = restartRecovery.get(owner);
  if (!recovery) {
    recovery = {
      ready: createDeferredCore(),
      agents: new Map(),
      admissions: createRestartAdmissionQueue(4),
    };
    restartRecovery.set(owner, recovery);
  }
  return recovery;
}

class DeferredRestartInputs extends Map<string, () => Promise<void>> {
  readonly pending = new Set<Promise<void>>();
  incomplete = false;
  checkpoint?: () => Promise<void>;

  async finishIfReady() {
    if (this.size || this.pending.size || this.incomplete || !this.checkpoint) {
      return;
    }
    const complete = this.checkpoint;
    this.checkpoint = undefined;
    await complete();
  }

  track(promise: Promise<void>) {
    const work = promise
      .finally(() => {
        this.pending.delete(work);
      })
      .then(() => this.finishIfReady());
    this.pending.add(work);
  }
}

type PreservedRestartQueue = {
  clearing?: Promise<boolean>;
  release: () => void;
  retire?: () => Promise<void>;
};

type PendingRestartTurn = RestartStopSelection & {
  stop: AbortController;
  queueClear?: RestartQueueClear;
  preservedQueue?: PreservedRestartQueue;
  retryStop?: () => Promise<void>;
  finish: (error?: unknown) => void;
};

function registerPendingRestartTurn(
  { context, signal }: Pick<RestartResumeParams, "context" | "signal">,
  target: RestartStoreTarget,
  sessionKey: string,
  entry: InternalSessionEntry,
): PendingRestartTurn {
  const stop = new AbortController();
  const finished = createDeferredCore();
  void finished.promise.catch(() => {});
  const pendingTurn: PendingRestartTurn = {
    stop,
    waitingRunId: restartTurnRunId(entry),
    finish,
  };
  const unregister = registerWaitingRestartTurn(
    {
      agentId: parseAgentSessionKey(sessionKey)?.agentId ?? target.agentId,
      storePath: target.storePath,
      sessionKey,
      sessionId: entry.sessionId,
      get runId() {
        return pendingTurn.waitingRunId;
      },
      stop: async (request) => {
        if (request.clearQueued) {
          pendingTurn.queueClear ??= request;
        } else if (!stop.signal.aborted || !request.runId) {
          pendingTurn.namedStopRunId = request.runId;
        }
        stop.abort(new Error("The interrupted turn was stopped."));
        await (pendingTurn.retryStop?.() ?? finished.promise);
      },
    },
    context.resolveGatewayContext,
  );
  const shutdown = () => finish(signal.reason);
  function finish(error?: unknown) {
    unregister();
    signal.removeEventListener("abort", shutdown);
    if (error !== undefined) {
      finished.reject(error);
    } else {
      finished.resolve();
    }
  }
  signal.addEventListener("abort", shutdown, { once: true });
  return pendingTurn;
}

function registerPreparedRestartTurns(
  { context, signal }: RestartResumeParams,
  stores: PreparedRestartStore[],
): Map<PreparedRestartSession, PendingRestartTurn> {
  const pending = new Map<PreparedRestartSession, PendingRestartTurn>();
  for (const store of stores) {
    for (const { sessionKey, entry } of store.entries) {
      const session = store.sessions.get(sessionKey);
      const skip = restartResumeSkipReason(sessionKey, entry);
      if (
        !session ||
        isRestartResumeEntryOutOfScope(entry) ||
        (entry.resumeAfterRestart &&
          isCompletedRestartResumeSelection(entry, entry.resumeAfterRestart)) ||
        (skip && skip !== "subagent") ||
        (!entry.resumeAfterRestart &&
          !entry.mainRestartRecovery &&
          !(entry.lifecycleRunId && entry.status === undefined))
      ) {
        continue;
      }
      pending.set(
        session,
        registerPendingRestartTurn({ context, signal }, store.target, sessionKey, entry),
      );
    }
  }
  return pending;
}

function resumePreparedRestartStores(
  params: RestartResumeParams,
  agentId: string,
  prepared: PreparedRestartStore[],
  deferred: DeferredRestartInputs,
  pendingTurns: Map<PreparedRestartSession, PendingRestartTurn>,
): Promise<void> {
  const recovery = getRestartRecovery(params.context);
  let work = recovery.agents.get(agentId);
  if (!work) {
    work = Promise.resolve().then(() =>
      withAgentInputRecovery(params.context.agentDatabaseStartup, agentId, async () => {
        const previousAdmission = new Map<string, PreparedRestartSession>();
        const previousCustody = new Map<string, RestartCustodyPreparation>();
        const stores = prepared.map((store) => {
          const predecessors = new Map<string, PreparedRestartSession>();
          for (const [key, session] of store.sessions) {
            const previous = previousAdmission.get(key);
            if (previous) {
              predecessors.set(key, previous);
            }
            previousAdmission.set(key, session);
          }
          return resumeRestartStore(
            params,
            store,
            deferred,
            recovery.admissions,
            predecessors,
            previousCustody,
            pendingTurns,
          );
        });
        const results = await Promise.allSettled(stores);
        throwIfSettledRejected(results, "Restart store recovery failed");
        const through = prepared[0]?.windows?.at(-1)?.endedAt;
        if (through === undefined || deferred.incomplete) {
          return;
        }
        params.signal.throwIfAborted();
        const complete = () =>
          completeGatewayAgentRestartRecovery(agentId, through, prepared[0]?.target.env);
        if (!deferred.pending.size && !deferred.size) {
          await complete();
          return;
        }
        deferred.checkpoint = async () => {
          if (params.signal.aborted) {
            return;
          }
          try {
            await runWithGatewayIndependentRootWorkAdmission(
              complete,
              "startup:agent-session-resume",
              params.signal,
            );
          } catch (error) {
            if (!params.signal.aborted) {
              params.log.warn(
                `Could not record completed restart recovery for ${agentId}: ${String(error)}`,
              );
            }
          }
        };
      }),
    );
    recovery.agents.set(agentId, work);
  }
  return work;
}

export async function prepareAgentRestartRecovery(
  params: RestartResumeParams & {
    agentId: string;
    env: NodeJS.ProcessEnv;
    assertCurrent: () => void;
  },
) {
  const targets = (await discoverRestartSessionStores(params, params.env, params.agentId)).filter(
    (target) => target.physicalAgentId === params.agentId,
  );
  params.assertCurrent();
  const prepared = await prepareRestartStores(params, targets);
  params.assertCurrent();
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
  const deferred = new DeferredRestartInputs();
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
  const pendingTurns = registerPreparedRestartTurns({ context, signal, log }, prepared);
  return {
    sessions,
    deferred,
    discard: () => {
      const error = new Error("Restart preparation was discarded before database publication.");
      for (const turn of pendingTurns.values()) {
        turn.finish(error);
      }
    },
    prioritize: (sessionKey: string) => {
      for (const store of prepared) {
        prioritizeRestartSession(store.sessions.get(sessionKey));
      }
    },
    run: async () => {
      try {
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
                pendingTurns,
              );
            }),
          "startup:agent-session-resume",
          signal,
        );
      } catch (error) {
        for (const turn of pendingTurns.values()) {
          turn.finish(error);
        }
        throw error;
      }
    },
  };
}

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
  store: PreparedRestartStore,
  deferred: DeferredRestartInputs,
  admissions: RestartAdmissionQueue,
  predecessors: ReadonlyMap<string, PreparedRestartSession>,
  previousCustody: Map<string, RestartCustodyPreparation>,
  pendingTurns: Map<PreparedRestartSession, PendingRestartTurn>,
): Promise<void> {
  const { target, entries, orphaned, outOfScope, windows, sessions } = store;
  const summary = createRestartResumeSummary("startup");
  const entriesByKey = new Map(entries.map((row) => [row.sessionKey, row.entry]));
  const queuedByKey = new Map(orphaned.map((row) => [row.sessionKey, row]));
  const ended = new Set(outOfScope);
  const resumedInputIds = new Set<string>();
  const skipResume = new Set<RestartCustodyPreparation>();
  for (const { sessionKey } of entries) {
    summary.record(
      parseAgentSessionKey(sessionKey)?.agentId ?? target.agentId,
      sessionKey,
      "resume-incomplete",
    );
  }
  try {
    const metadataSettlement = settleRestartStoreMetadata(
      { signal, log },
      store,
      predecessors,
      (agentId, sessionKey, reason) => summary.record(agentId, sessionKey, reason),
    );
    const createCustodyPreparation = (sessionKey: string): RestartCustodyPreparation => {
      const previous = predecessors.get(sessionKey);
      const sharedBy = new Set<() => boolean>();
      const entry = entriesByKey.get(sessionKey);
      let custody: Promise<RestartCompletionCustody> | undefined;
      const prepare = () =>
        prepareRestartCompletionCustody(
          { context, signal, log },
          { target, entries: entry ? [{ sessionKey, entry }] : [] },
        );
      return {
        predecessor: previous,
        metadataSettlement,
        sharedBy,
        prepare: () => {
          custody ??= Promise.all([metadataSettlement, previous?.ready.promise]).then(async () => {
            if (sharedBy.size === 0) {
              return prepare();
            }
            const release = await admissions.acquire(
              signal,
              () => [...sharedBy].some((human) => human()),
              "custody",
            );
            try {
              signal.throwIfAborted();
              return await prepare();
            } finally {
              release();
            }
          });
          return custody;
        },
        resume: async () => (await custody)?.resume(),
      };
    };
    const preparations = new Map(
      [...sessions].map(([key, session]) => [key, { session, own: createCustodyPreparation(key) }]),
    );
    const plannedAdmissions = [...preparations].map(([sessionKey, { session, own }]) => {
      const entry = entriesByKey.get(sessionKey);
      const human = hasHumanRestartRequester(sessionKey, entry);
      const isHuman = () => session.requested || human;
      const related = new Set([sessionKey]);
      if (entry) {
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
      }
      const dependencies: Promise<unknown>[] = [];
      const blockingSessions = new Set<PreparedRestartSession>();
      const shared: RestartCustodyPreparation[] = [];
      for (const key of related) {
        const earlier =
          key === sessionKey || entriesByKey.has(key) ? undefined : previousCustody.get(key);
        const predecessor = earlier ? earlier.predecessor : predecessors.get(key);
        if (earlier) {
          dependencies.push(earlier.metadataSettlement);
        }
        if (predecessor) {
          blockingSessions.add(predecessor);
        }
        if (key !== sessionKey) {
          const preparation = entriesByKey.has(key) ? preparations.get(key)?.own : earlier;
          if (preparation) {
            preparation.sharedBy.add(isHuman);
            shared.push(preparation);
          }
        }
      }
      if (shared.length > 0) {
        own.sharedBy.add(isHuman);
      }
      if (blockingSessions.size > 0) {
        session.predecessors = blockingSessions;
        for (const predecessor of blockingSessions) {
          if (session.requested) {
            prioritizeRestartSession(predecessor);
          }
          dependencies.push(predecessor.ready.promise);
        }
      }
      return { sessionKey, session, entry, own, shared, isHuman, dependencies };
    });
    for (const [sessionKey, { own }] of preparations) {
      if (entriesByKey.has(sessionKey)) {
        previousCustody.set(sessionKey, own);
      }
    }
    const settledMetadata = await metadataSettlement;
    for (const key of settledMetadata) {
      const session = sessions.get(key);
      if (session) {
        pendingTurns.get(session)?.finish();
        session.ready.resolve();
      }
    }
    type RestartSelection = {
      snapshot: InternalSessionEntry;
      committed?: InternalSessionEntry;
    };
    const resumeEntry = async (
      sessionKey: string,
      selection: RestartSelection,
      { assertCurrent: assertRecoveryCurrent, ownsInput }: RestartCompletionCustody,
      turn?: PendingRestartTurn,
    ): Promise<{ accessUnavailable: unknown } | { queueSessionId: string } | undefined> => {
      const stop = turn?.stop.signal;
      const snapshotEntry = selection.snapshot;
      const assertWanted = () => {
        signal.throwIfAborted();
        stop?.throwIfAborted();
      };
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
        const interruptedRunId = restartTurnRunId(snapshotEntry);
        if (interruptedRunId && !hasAgentRunContextExecutionOwner(interruptedRunId)) {
          await settleInterruptedSends({
            cfg: context.getRuntimeConfig(),
            env: target.env,
            scope: {
              agentId,
              sessionKey,
              sessionId: snapshotEntry.sessionId,
              storePath: target.storePath,
            },
            runId: interruptedRunId,
            completionOwnerSessionKey: snapshotEntry.completionOwnerSessionKey,
            assertCurrent: assertRecoveryCurrent,
          });
        }
        const resumed = await applySessionEntryReplacements<
          | {
              entry: InternalSessionEntry;
              marker: NonNullable<InternalSessionEntry["resumeAfterRestart"]>;
              savedMarker: InternalSessionEntry["resumeAfterRestart"];
              parked: ReturnType<typeof resolveSessionYieldWait>;
              skip: ReturnType<typeof restartResumeSkipReason>;
              childResume: boolean;
            }
          | { queueSessionId: string }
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
            if (
              stop &&
              !isSameRestartTurn(
                selected,
                selection.committed ?? snapshotEntry,
                selection.committed ? "committed" : "summary",
              )
            ) {
              skipReason = "turn-replaced";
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
            const retained =
              skip === "subagent" || selected.createdIndependently
                ? findRestartRetainedSubagentRun(sessionKey)
                : undefined;
            const resolved = resolveStartupRestartMarker(selected, sameRun, {
              parked,
              skip,
              windows: context.restartLoopBreakerTripped ? undefined : windows,
              retained:
                skip === "subagent" ||
                (retained &&
                  isRestartRecoveryPending(selected, {
                    runId: retained.runId,
                    sessionId: retained.childSessionIdentity?.sessionId,
                  }))
                  ? retained
                  : undefined,
            });
            const { orphanedRun, marker, reason } = resolved;
            const childResume =
              skip === "subagent" && Boolean(parked || selected.resumeAfterRestart || orphanedRun);
            const ownsTurn = (!skip || childResume) && reason !== "scope-changed";
            skipReason = reason ?? skipReason;
            const entry = {
              ...selected,
              resumeAfterRestart:
                (!parked || parked === "resume" || stop?.aborted) && ownsTurn ? marker : undefined,
              mainRestartRecovery: undefined,
              ...(orphanedRun
                ? derivePersistedSessionLifecyclePatch({
                    entry: selected,
                    currentLifecycleGeneration: getAgentEventLifecycleGeneration(),
                    event: {
                      runId: orphanedRun,
                      ts: Date.now(),
                      data:
                        reason === "reply-completed"
                          ? { phase: "end" }
                          : { phase: "end", aborted: true, stopReason: "restart" },
                    },
                  })
                : reason === "reply-completed" &&
                    (selected.abortedLastRun || selected.status === "killed")
                  ? { status: "done" as const, abortedLastRun: false }
                  : {}),
            };
            return {
              result: marker
                ? {
                    entry,
                    marker,
                    savedMarker: selected.resumeAfterRestart,
                    parked,
                    skip,
                    childResume,
                  }
                : ownsTurn
                  ? { queueSessionId: entry.sessionId }
                  : undefined,
              replacements:
                orphanedRun ||
                selected.mainRestartRecovery ||
                entry.resumeAfterRestart !== selected.resumeAfterRestart
                  ? [{ sessionKey, entry }]
                  : undefined,
            };
          },
        });
        if (!resumed || "queueSessionId" in resumed) {
          if (skipReason === "scope-changed") {
            ended.add(sessionKey);
          }
          summary.record(agentId, sessionKey, skipReason);
          if (skipReason === "scope-changed" || skipReason === "orphaned-run-interrupted") {
            await settleRestartRetainedSubagentRun(sessionKey);
          }
          return resumed;
        }
        const { entry, marker, savedMarker, parked, skip, childResume } = resumed;
        selection.committed = entry;
        const pendingShell = selectPendingRestartShellCalls(entry, marker);
        let admissionStage = "principal";
        if (skip && !childResume) {
          summary.record(agentId, sessionKey, skip);
          log.warn(
            `Skipped restart resume for ${sessionKey}: session is archived or has another execution owner`,
          );
          return undefined;
        }
        if (!stop?.aborted && parked === "unreachable") {
          await recordUnreachableYieldFailure({ sessionKey, agentId, entry, signal });
          summary.record(agentId, sessionKey, "yield-source-unavailable");
        } else if (!stop?.aborted && parked === "waiting") {
          summary.record(agentId, sessionKey, "parked");
          log.warn(
            `Parked restart resume (yield-waiting): ${truncateUtf16Safe(JSON.stringify({ agentId, sessionKey }), 1024)}`,
          );
        } else {
          let failed = false;
          let stopped = false;
          let shellAcknowledged = false;
          let pendingShellCalls: number | undefined;
          let replacement: Promise<unknown> | undefined;
          let browser = false;
          try {
            const operatorSource = selectRestartResumeOperatorSource(entry, marker);
            browser =
              !childResume &&
              operatorSource.kind === "gateway" &&
              operatorSource.snapshot?.sourceIngress === "control-ui";
            assertWanted();
            const memoryImport = marker.memoryImport && {
              kind: marker.memoryImport.kind,
              sources: marker.memoryImport.sources.filter((source) => source !== "dreams"),
            };
            if (memoryImport?.sources.length === 0) {
              throw new Error(
                "The selected diary is no longer available. Choose another source in Knowledge.",
              );
            }
            const requiredQueuedStartScope = memoryImport ? "operator.write" : undefined;
            authority = await prepareSessionSystemTurnAuthority({
              context,
              ...target,
              agentId,
              sessionKey,
              sessionId: entry.sessionId,
              preserveRecordedSource: true,
              operatorSource,
              requiredQueuedStartScope,
              assertCurrent: assertWanted,
            });
            requesterSignal = authority?.authority.signal;
            admissionStage = "target";
            const captured = await captureSessionEventTargetForHost(agentId, sessionKey, {
              operatorAuthority: authority?.authority,
              // A run started by a restricted session resumes within that session's ceiling.
              permissionCeiling: operatorSource.permissionCeiling,
              restored: {
                policy:
                  marker.sourcePolicy === undefined
                    ? pendingShell?.notice?.sourcePolicy
                    : marker.sourcePolicy,
              },
              requiredQueuedStartScope,
              assertCurrent: assertWanted,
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
              const { sessionWorktreeSetupRequest } =
                await import("./session-worktree-preparation.js");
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
                setup:
                  marker.operatorSource?.kind === "gateway" &&
                  sessionWorktreeSetupRequest({
                    runId: marker.sourceRunId,
                    authority: authority?.authority,
                    getCurrentConfig: context.getRuntimeConfig,
                  }),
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
            pendingShellCalls = unresolved?.calls.length;
            const shellRoute = unresolved && resolveInterruptedShellNoticeRoute(unresolved, marker);
            const originalRoute =
              shellRoute ?? (marker.route?.channel && marker.route.to ? marker.route : undefined);
            const local =
              browser ||
              marker.route?.channel === INTERNAL_MESSAGE_CHANNEL ||
              Boolean(marker.route && !originalRoute);
            const showProgress =
              !childResume &&
              !memoryImport &&
              !parked &&
              (operatorSource.kind === "channel" || operatorSource.kind === "channel-owner") &&
              resolveSendPolicy({
                cfg: context.getRuntimeConfig(),
                entry,
                sessionKey,
                channel: originalRoute?.channel ?? captured.deliveryContext?.channel,
                chatType: entry.chatType,
              }) === "allow";
            const progress = completionRequiresMessageToolDelivery({
              cfg: context.getRuntimeConfig(),
              requesterEntry: entry,
              requesterSessionKey: sessionKey,
            })
              ? { startTyping: context.lifecycleRuntime?.startTyping }
              : context.lifecycleRuntime;
            admissionStage = "session-event";
            const savedImport =
              memoryImport &&
              (await findTranscriptEvent(
                { ...target, agentId, sessionKey, sessionId: entry.sessionId },
                { kind: "memory-import" },
                signal,
              ));
            const importPrompt = extractTextFromChatContent(
              asOptionalRecord(asOptionalRecord(savedImport?.event)?.message)?.content,
              { joinWith: "\n", normalizeText: (text) => text.trim() },
            );
            const helper = childResume ? findRestartRetainedSubagentRun(sessionKey) : undefined;
            const unreadTask =
              helper &&
              (await readUnreadSubagentTask(
                { ...target, agentId, sessionKey, sessionId: entry.sessionId },
                helper.taskRunId ?? helper.runId,
              ));
            const receipt = withPluginRuntimeGatewayContextResolver(
              context.resolveGatewayContext,
              () =>
                enqueueSessionEventForHost(
                  importPrompt ??
                    unreadTask?.text ??
                    buildGatewayRestartResumeText(marker.sourceRunId, Boolean(unresolved)),
                  {
                    agentId,
                    sessionKey,
                    source: "restart",
                    restartTraceparent: marker.traceparent,
                    restartProgress: showProgress ? progress : undefined,
                    sourceRunId: marker.sourceRunId,
                    memoryImport,
                    recoverQueuedInput: unreadTask?.row,
                    assertAcceptanceCurrent: memoryImport ? authority?.assertCurrent : undefined,
                    expectedTarget: captured,
                    abortSignal: stop ? AbortSignal.any([signal, stop]) : signal,
                    ...(!local &&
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
                        : unresolved && { deliver: false })),
                    ...((memoryImport || local) && {
                      deliver: false as const,
                      deliveryContext: { channel: INTERNAL_MESSAGE_CHANNEL, to: sessionKey },
                    }),
                  },
                ),
            );
            const accepted = acceptRestartResumeReceipt(receipt, sessionKey, authority, log);
            authority = undefined;
            await accepted;
            if (unreadTask) {
              resumedInputIds.add(unreadTask.row.input_id);
            }
            replacement = memoryImport ? receipt.settled : undefined;
            summary.record(agentId, sessionKey, "resumed", pendingShellCalls);
          } catch (error) {
            signal.throwIfAborted();
            if (admissionStage === "shell-recovery") {
              throw error;
            }
            if (!stop?.aborted && isOperatorAuthorityUnavailable(error)) {
              return { accessUnavailable: error };
            }
            if (pendingShell) {
              pendingShellCalls = await pauseInterruptedShellTurn({
                target: { ...target, agentId, sessionKey },
                entry,
                marker,
                assertCurrent: () => {
                  assertRecoveryCurrent();
                  requesterSignal?.throwIfAborted();
                },
                stopSelection: turn && { turn, assertCurrent: assertRecoveryCurrent },
                transcriptOnly: browser || admissionStage !== "session-event",
              });
              shellAcknowledged = pendingShellCalls > 0;
            }
            failed = true;
            if (!stop?.aborted) {
              const shellNoticeSent =
                pendingShell &&
                pendingShellCalls &&
                admissionStage === "session-event" &&
                resolveInterruptedShellNoticeRoute(pendingShell, marker);
              await recordRestartResumeFailure({
                target: { ...target, agentId, sessionKey },
                entry,
                savedMarker,
                runId:
                  snapshotEntry.activeWriterRunId ??
                  snapshotEntry.lifecycleRunId ??
                  marker.sourceRunId,
                admissionStage,
                error,
                signal,
                log,
                noteContext:
                  childResume || marker.memoryImport || shellNoticeSent ? undefined : context,
              });
            }
            if (turn) {
              turn.waitingRunId = undefined;
            }
            stopped = stop?.aborted === true;
            summary.record(
              agentId,
              sessionKey,
              stopped ? "stopped" : "admission-failed",
              pendingShellCalls,
            );
          }
          const acknowledge = () =>
            acknowledgeRestartResumeMarker(
              { ...target, agentId, sessionKey },
              entry,
              marker,
              assertRecoveryCurrent,
              failed,
              stopped ? turn : undefined,
            );
          if (replacement) {
            void replacement
              .then(acknowledge)
              .catch((error: unknown) =>
                log.warn(`Could not settle restart recovery for ${sessionKey}: ${String(error)}`),
              );
          } else {
            const acknowledged = shellAcknowledged || (await acknowledge());
            if (failed && (!stopped || acknowledged)) {
              await settleRestartRetainedSubagentRun(sessionKey);
            }
            if (failed && !acknowledged) {
              return undefined;
            }
          }
        }
        return { queueSessionId: entry.sessionId };
      } catch (error) {
        signal.throwIfAborted();
        if (stop?.aborted) {
          throw error;
        }
        deferred.incomplete = true;
        log.warn(`Skipped restart resume for ${sessionKey}: ${String(error)}`);
      } finally {
        authority?.release();
      }
      return undefined;
    };
    const retryInBackground = (
      sessionKey: string,
      retry: () => Promise<void>,
      shouldRetry: (error?: unknown) => boolean,
      warn: (error: unknown) => void,
    ) => {
      const owner = context.agentDatabaseStartup;
      void runInDetachedAsyncContext(async () => {
        let delayMs = 250;
        for (;;) {
          await sleepWithAbort(delayMs, signal, { ref: false });
          if (!shouldRetry() || deferred.get(sessionKey) !== retry) {
            return;
          }
          try {
            if (owner) {
              await owner.waitForAgentPreparation(target.physicalAgentId, {
                signal,
                forInput: true,
                sessionKey,
              });
            } else {
              await retry();
            }
            return;
          } catch (error) {
            if (!shouldRetry(error)) {
              throw error;
            }
          }
          delayMs = Math.min(delayMs * 2, 8_000);
        }
      }).catch((error: unknown) => {
        if (!signal.aborted && shouldRetry()) {
          warn(error);
        }
      });
    };
    const clearSavedInputs = async (
      sessionKey: string,
      sessionId: string,
      request: RestartQueueClear,
    ) => {
      const targets = store.queuedInputDiscoveryComplete
        ? orphaned
        : await listOrphanedSessionPendingInputTargets(target);
      const queued = targets.find((row) => matchesSessionTranscriptRef(row, sessionKey, sessionId));
      if (!queued) {
        return false;
      }
      const agentId = parseAgentSessionKey(queued.sessionKey)?.agentId ?? target.agentId;
      const remaining = await continueSessionQueuedInputs(
        context,
        { ...target, ...queued, agentId },
        {
          signal,
          assertCurrent: () => request.assertCurrent?.(),
          endCause: "user-stop",
        },
      );
      if (remaining) {
        throw remaining.error;
      }
      return true;
    };
    const settleWaitingTurn = async (
      sessionKey: string,
      turn: PendingRestartTurn | undefined,
      result: Awaited<ReturnType<typeof resumeEntry>>,
    ) => {
      let cleared = false;
      if (turn?.revokeNamedStop && (!turn.namedStopRunId || turn.queueClear)) {
        await turn.revokeNamedStop(
          turn.namedStopRunId ? turn.queueClear?.assertCurrent : undefined,
        );
      }
      if (turn && result && "queueSessionId" in result) {
        const sessionId = result.queueSessionId;
        const queued = queuedByKey.get(sessionKey);
        if (turn.queueClear) {
          cleared = (await clearSavedInputs(sessionKey, sessionId, turn.queueClear)) || !queued;
        } else if (
          turn.stop.signal.aborted &&
          queued &&
          matchesSessionTranscriptRef(queued, sessionKey, sessionId)
        ) {
          signal.throwIfAborted();
          const queue: PreservedRestartQueue = {
            release: () => {
              unregister();
              signal.removeEventListener("abort", queue.release);
            },
          };
          const clear = async (request: RestartQueueClear) => {
            if (turn.namedStopRunId) {
              await turn.revokeNamedStop?.(request.assertCurrent);
            }
            return clearSavedInputs(sessionKey, sessionId, request);
          };
          const unregister = registerWaitingRestartTurn(
            {
              sessionKey,
              sessionId,
              agentId: parseAgentSessionKey(sessionKey)?.agentId ?? target.agentId,
              storePath: target.storePath,
              queueOnly: true,
              stop: async (request) => {
                if (request.clearQueued) {
                  await (queue.clearing ??= clear(request)
                    .catch((error: unknown) => {
                      deferred.incomplete = true;
                      throw error;
                    })
                    .finally(async () => {
                      queue.release();
                      await queue.retire?.();
                    }));
                }
              },
            },
            context.resolveGatewayContext,
          );
          signal.addEventListener("abort", queue.release, { once: true });
          turn.preservedQueue = queue;
        }
      }
      turn?.finish();
      return cleared;
    };
    const replayQueuedInputs = async (
      session: PreparedRestartStore["orphaned"][number],
      { ownsInput }: RestartCompletionCustody,
      isHuman: () => boolean,
      queue?: PreservedRestartQueue,
    ) => {
      const agentId = parseAgentSessionKey(session.sessionKey)?.agentId ?? target.agentId;
      const endCause = ended.has(session.sessionKey) ? "restart-unrecoverable" : undefined;
      const defer = (remaining: Awaited<ReturnType<typeof continueSessionQueuedInputs>>) => {
        if (!remaining) {
          return;
        }
        const retry = async () => {
          try {
            await remaining.resume();
          } catch (error) {
            if (!queue?.clearing) {
              throw error;
            }
          }
          if (queue?.clearing) {
            await queue.clearing;
          } else {
            await retire();
          }
        };
        const retire = async () => {
          queue?.release();
          if (deferred.get(session.sessionKey) === retry) {
            deferred.delete(session.sessionKey);
            await deferred.finishIfReady();
          }
        };
        if (queue) {
          queue.retire = retire;
        }
        deferred.set(session.sessionKey, retry);
        if (remaining.retryScriptWake) {
          retryInBackground(
            session.sessionKey,
            retry,
            (error) =>
              error === undefined ? remaining.retryScriptWake : remaining.shouldRetry(error),
            (error) =>
              log.warn(
                `Script follow-up remains pending for ${session.sessionKey}: ${String(error)}`,
              ),
          );
        }
      };
      try {
        const remaining = await continueSessionQueuedInputs(
          context,
          { ...target, ...session, agentId },
          {
            signal,
            assertCurrent: () => {
              signal.throwIfAborted();
              if (queue?.clearing) {
                throw new Error("The preserved restart queue is being cleared.");
              }
            },
            endCause,
            ownsInput: (row) => resumedInputIds.has(row.input_id) || ownsInput(row, agentId),
            physicalAgentId: target.physicalAgentId,
            acquireAdmission: () => admissions.acquire(signal, isHuman),
          },
        );
        if (remaining && !queue?.clearing) {
          defer(remaining);
          return false;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (!queue?.clearing) {
          deferred.incomplete = true;
          log.warn(`Skipped queued input recovery for ${session.sessionKey}: ${String(error)}`);
        }
      }
      queue?.release();
      return queue?.clearing ?? false;
    };
    const retryWhenAccessReturns = (
      { sessionKey, session, own, isHuman }: (typeof plannedAdmissions)[number],
      selection: RestartSelection,
      reason: unknown,
    ) => {
      const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? target.agentId;
      const turn =
        pendingTurns.get(session) ??
        registerPendingRestartTurn({ context, signal }, target, sessionKey, selection.snapshot);
      const { stop } = turn;
      const finished = createDeferredCore();
      let waiting = true;
      let flight: Promise<void> | undefined;
      const resume = async () => {
        const custody = await own.prepare();
        const result = await resumeEntry(sessionKey, selection, custody, turn);
        if (result && "accessUnavailable" in result) {
          throw result.accessUnavailable;
        }
        waiting = false;
        try {
          if (await settleWaitingTurn(sessionKey, turn, result)) {
            return;
          }
          const queued = queuedByKey.get(sessionKey);
          if (queued && (await replayQueuedInputs(queued, custody, isHuman, turn.preservedQueue))) {
            return;
          }
          await own.resume();
        } catch (error) {
          turn.finish(error);
          deferred.incomplete = true;
          throw error;
        } finally {
          if (deferred.get(sessionKey) === retry) {
            deferred.delete(sessionKey);
          }
          finished.resolve();
        }
      };
      const attempt = () =>
        (flight ??= runInDetachedAsyncContext(() =>
          runWithGatewayIndependentRootWorkAdmission(
            async () => {
              const release = await admissions.acquire(signal, isHuman);
              try {
                await withAgentInputRecovery(
                  context.agentDatabaseStartup,
                  target.physicalAgentId,
                  () =>
                    withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, resume),
                );
              } finally {
                release();
              }
            },
            "startup:agent-session-resume",
            signal,
          ),
        ).finally(() => {
          flight = undefined;
        }));
      const retry = Object.assign(
        async () => {
          await attempt();
          const remaining = deferred.get(sessionKey);
          if (remaining && remaining !== retry) {
            await remaining();
          }
        },
        { settled: finished.promise },
      );
      turn.retryStop = async () => {
        try {
          await flight;
        } catch (error) {
          if (!waiting || !isOperatorAuthorityUnavailable(error)) {
            throw error;
          }
        }
        if (waiting) {
          await attempt();
        }
      };
      pendingTurns.delete(session);
      skipResume.add(own);
      deferred.set(sessionKey, retry);
      deferred.track(finished.promise);
      summary.record(agentId, sessionKey, "waiting-for-access");
      log.warn(`Restart resume for ${sessionKey} is waiting for access: ${String(reason)}`);
      retryInBackground(
        sessionKey,
        retry,
        (error) =>
          error === undefined || stop.signal.aborted || isOperatorAuthorityUnavailable(error),
        (error) => log.warn(`Restart resume remains saved for ${sessionKey}: ${String(error)}`),
      );
    };
    const preserved = new Set<RestartCustodyPreparation>();
    const pending: Promise<void>[] = [];
    for (const planned of plannedAdmissions) {
      const { sessionKey, session, entry, own, shared, isHuman, dependencies } = planned;
      const pendingTurn = pendingTurns.get(session);
      if (settledMetadata.has(sessionKey)) {
        continue;
      }
      pending.push(
        (async () => {
          await Promise.all(dependencies);
          session.predecessors = undefined;
          const admit = async (admissionSignal: AbortSignal) => {
            const waitForCustody = (preparation: RestartCustodyPreparation) =>
              racePromiseWithAbortSignal(() => preparation.prepare(), admissionSignal);
            if (own.sharedBy.size > 0) {
              own.sharedBy.add(isHuman);
              await waitForCustody(own);
            }
            for (const preparation of shared) {
              await waitForCustody(preparation);
            }
            const release = await admissions.acquire(admissionSignal, isHuman);
            try {
              return { release, custody: await waitForCustody(own) };
            } catch (error) {
              release();
              throw error;
            }
          };
          let admitted: Awaited<ReturnType<typeof admit>> | undefined;
          try {
            try {
              admitted = await admit(
                pendingTurn ? AbortSignal.any([signal, pendingTurn.stop.signal]) : signal,
              );
            } catch (error) {
              signal.throwIfAborted();
              if (!pendingTurn?.stop.signal.aborted) {
                throw error;
              }
            }
            const settlement =
              admitted?.custody ??
              (await prepareRestartCompletionCustody(
                { context, signal, log },
                { target, entries: [] },
              ));
            signal.throwIfAborted();
            const selection = entry && { snapshot: entry };
            let result =
              selection && (await resumeEntry(sessionKey, selection, settlement, pendingTurn));
            if (
              result &&
              "accessUnavailable" in result &&
              selection &&
              pendingTurn?.stop.signal.aborted
            ) {
              result = await resumeEntry(sessionKey, selection, settlement, pendingTurn);
            }
            if (result && "accessUnavailable" in result && selection) {
              retryWhenAccessReturns(planned, selection, result.accessUnavailable);
              return;
            }
            if (await settleWaitingTurn(sessionKey, pendingTurn, result)) {
              return;
            }
            const queued = queuedByKey.get(sessionKey);
            if (queued || pendingTurn?.stop.signal.aborted) {
              try {
                admitted ??= await admit(signal);
              } catch (error) {
                pendingTurn?.preservedQueue?.release();
                throw error;
              }
              if (
                queued &&
                (await replayQueuedInputs(
                  queued,
                  admitted.custody,
                  isHuman,
                  pendingTurn?.preservedQueue,
                ))
              ) {
                return;
              }
              if (pendingTurn?.stop.signal.aborted) {
                preserved.add(own);
              }
            }
          } finally {
            admitted?.release();
          }
        })()
          .catch((error: unknown) => {
            skipResume.add(own);
            pendingTurn?.finish(error);
            throw error;
          })
          .finally(session.ready.resolve),
      );
    }
    const results = await Promise.allSettled(pending);
    summary.publish();
    for (const { own, session } of preparations.values()) {
      signal.throwIfAborted();
      if (
        !skipResume.has(own) &&
        (!pendingTurns.get(session)?.stop.signal.aborted || preserved.has(own))
      ) {
        try {
          await own.resume();
        } catch (reason) {
          results.push({ status: "rejected", reason });
        }
      }
    }
    throwIfSettledRejected(results, "Restart session recovery failed");
  } finally {
    for (const { ready } of sessions.values()) {
      ready.resolve();
    }
    summary.publish();
  }
}
