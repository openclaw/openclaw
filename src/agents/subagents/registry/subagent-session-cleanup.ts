import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayClientRequestError } from "../../../../packages/gateway-client/src/request-error.js";
import type { SessionsDeleteParams } from "../../../../packages/gateway-protocol/src/index.js";
import { runOutsideAdmittedTurnScopes } from "../../../auto-reply/reply/queue/drain-admission-scope.js";
import { isSessionLifecycleChangedGatewayError } from "../../../config/sessions/lifecycle.js";
import { isSameSessionOccurrence } from "../../../config/sessions/session-archive-undo.js";
import { assertCapturedSessionEntryReadSource } from "../../../config/sessions/session-entry-read-source.js";
import type { CapturedSessionEntryReadSource } from "../../../config/sessions/session-entry-read-source.types.js";
import { prepareGatewayLifecycleDispatch } from "../../../gateway/server-lifecycle-runtime-context.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import type { ExpectedSessionMutationTarget } from "../../../gateway/session-sharing-authorization.js";
import { resolveSessionStoreKey } from "../../../gateway/session-store-key.js";
import { createSubsystemLogger } from "../../../logging/subsystem.js";
import {
  getCanonicalGatewayContextResolver,
  getGatewayContextLifetime,
  withPluginRuntimeGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import {
  isGatewayRestartDrainError,
  runWithGatewayDetachedWorkAdmission,
} from "../../../process/gateway-work-admission.js";
import { runWithSessionControllerCleanup } from "../../../sessions/session-controller.owner-context.js";
import { isSessionRunActive } from "../../../sessions/session-controller.queries.js";
import { runOutsideAsyncWorkScope } from "../../../shared/async-work-scope.js";
import { createLazyRuntimeModule } from "../../../shared/lazy-runtime.js";
import type { loadRequesterSessionEntry } from "../announce/subagent-announce-delivery.runtime.js";
import type { SpawnSubagentMode } from "../spawn/subagent-spawn.types.js";
import {
  resolveSubagentChildAgentId,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import { buildSubagentSessionListReadIndex } from "./subagent-registry-read.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";

export type SubagentChildSessionCleanupSource = {
  source?: CapturedSessionEntryReadSource;
  agentId: string;
  sessionKey: string;
  sessionIdentity: NonNullable<SubagentRunRecord["childSessionIdentity"]>;
  deleted?: true;
  undispatchedMarker?: number;
};

type ChildCleanupSelection =
  | { status: "changed" }
  | { status: "deleted" }
  | {
      status: "ready";
      childAgentId: string;
      childSessionKey: string;
      sessionIdentity: NonNullable<SubagentRunRecord["childSessionIdentity"]>;
      expectedSessionMutationTarget?: ExpectedSessionMutationTarget;
      assertSourceCurrent(): void;
      recordDeleted(): void;
      readonly undispatchedMarker: number | undefined;
      recordUndispatchedMarker(marker: number): void;
      clearUndispatchedMarker(marker?: number): void;
    };

export function captureSubagentChildCleanupSource(
  sources: Map<object, SubagentChildSessionCleanupSource>,
  entry: SubagentRunRecord,
  currentSession: Awaited<ReturnType<typeof loadRequesterSessionEntry>>,
): ChildCleanupSelection {
  const childAgentId = resolveSubagentChildAgentId(entry);
  if (currentSession.agentId !== childAgentId) {
    return { status: "changed" };
  }
  // The requester spelling can differ from the Gateway's canonical deletion target.
  const canonicalKey = resolveSessionStoreKey({
    cfg: currentSession.cfg,
    sessionKey: entry.childSessionKey,
    storeAgentId: childAgentId,
  });
  const key = getSubagentRunRuntimeKey(entry);
  let captured = sources.get(key);
  if (captured) {
    if (captured.source && !currentSession.source) {
      throw new Error("Cannot verify the captured child cleanup database.");
    }
    if (
      captured.agentId !== childAgentId ||
      captured.sessionKey !== canonicalKey ||
      captured.source?.agentId !== currentSession.source?.agentId ||
      captured.source?.databaseIdentity !== currentSession.source?.databaseIdentity ||
      captured.source?.databaseBirthtime !== currentSession.source?.databaseBirthtime
    ) {
      return { status: "changed" };
    }
    if (
      captured.deleted === true &&
      !currentSession.entry &&
      entry.childSessionIdentity &&
      isSameSessionOccurrence(captured.sessionIdentity, entry.childSessionIdentity)
    ) {
      // Absence only settles a retry after this process deleted the same child incarnation.
      if (captured.source) {
        assertCapturedSessionEntryReadSource(captured.source);
      }
      return { status: "deleted" };
    }
  }
  const authority = resolveSubagentChildAuthority(entry, currentSession.entry ?? null);
  if (authority.status !== "verified") {
    return { status: "changed" };
  }
  if (captured && !isSameSessionOccurrence(captured.sessionIdentity, authority.sessionIdentity)) {
    return { status: "changed" };
  }
  if (!captured) {
    captured = {
      source: currentSession.source,
      agentId: authority.childAgentId,
      sessionKey: canonicalKey,
      sessionIdentity: authority.sessionIdentity,
    };
    sources.set(key, captured);
  }
  const selected = captured;
  return {
    status: "ready",
    childAgentId: authority.childAgentId,
    childSessionKey: selected.sessionKey,
    sessionIdentity: authority.sessionIdentity,
    ...(selected.source
      ? {
          expectedSessionMutationTarget: {
            agentId: authority.childAgentId,
            sessionKey: selected.sessionKey,
            storePath: selected.source.path,
            sessionId: authority.sessionIdentity.sessionId,
          },
        }
      : {}),
    assertSourceCurrent() {
      if (selected.source) {
        assertCapturedSessionEntryReadSource(selected.source);
      }
    },
    recordDeleted() {
      if (sources.get(key) === selected) {
        sources.set(key, { ...selected, deleted: true, undispatchedMarker: undefined });
      }
    },
    get undispatchedMarker() {
      return sources.get(key) === selected ? selected.undispatchedMarker : undefined;
    },
    recordUndispatchedMarker(marker) {
      if (sources.get(key) === selected) {
        selected.undispatchedMarker = marker;
      }
    },
    clearUndispatchedMarker(marker) {
      if (
        sources.get(key) === selected &&
        (marker === undefined || selected.undispatchedMarker === marker)
      ) {
        selected.undispatchedMarker = undefined;
      }
    },
  };
}

export function isSubagentSessionIdleForCleanup(params: {
  sessionId: string;
  childSessionKey: string;
  childAgentId: string;
}): boolean {
  return (
    !isSessionRunActive(params.sessionId) &&
    buildSubagentSessionListReadIndex(
      Date.now(),
      [params.childSessionKey],
      undefined,
      params.childAgentId,
    ).countPendingDescendantRuns(params.childSessionKey, {
      requesterAgentId: params.childAgentId,
    }) === 0
  );
}

export const loadSubagentSessionCleanupRuntime = createLazyRuntimeModule(
  () => import("../../../gateway/server-methods/sessions-delete.js"),
);

type CallGateway = (options: {
  method: "sessions.delete";
  params: SessionsDeleteParams;
  timeoutMs: number;
  prepareDispatchCurrent?: () => Promise<void>;
  assertDispatchCurrent?: () => void;
  expectedSessionMutationTarget?: ExpectedSessionMutationTarget;
  onDispatch?: () => void;
}) => Promise<unknown>;
type SubagentSessionCleanupOutcome = "deleted" | "changed" | "deferred" | "failed";
class SubagentSessionCleanupDeferredError extends Error {}

const DEFERRED_SESSION_CLEANUP_RETRY_MS = 5_000;
const DEFAULT_SESSION_CLEANUP_DELETE_FAILURE_RETRIES = 3;
const cleanupRetryTimers = new Map<string, NodeJS.Timeout>();
const log = createSubsystemLogger("agents/subagent-session-cleanup");

export function subagentSessionDeleteTarget(
  selected: Extract<ChildCleanupSelection, { status: "ready" }>,
) {
  const { childAgentId, sessionIdentity, expectedSessionMutationTarget } = selected;
  return {
    childAgentId,
    expectedSessionId: sessionIdentity.sessionId,
    expectedLifecycleRevision: sessionIdentity.lifecycleRevision,
    ...(expectedSessionMutationTarget ? { expectedSessionMutationTarget } : {}),
  };
}

type DeleteSubagentSessionForCleanupParams = Partial<
  ReturnType<typeof subagentSessionDeleteTarget>
> & {
  callGateway: CallGateway;
  gatewayBinding?: { resolveGatewayContext: GatewayContextResolver | undefined };
  prepareCurrent?: () => Promise<boolean>;
  isCurrent?: () => boolean;
  childSessionKey: string;
  spawnMode?: SpawnSubagentMode;
  emitLifecycleHooks?: boolean;
  deleteTranscript?: boolean;
  timeoutMs?: number;
  onError?: (error: unknown, requestDispatched: boolean) => void;
  onDispatch?: () => void;
  deleteFailureRetries?: number;
};

function clearDeferredCleanupRetry(childSessionKey: string): void {
  const existing = cleanupRetryTimers.get(childSessionKey);
  if (!existing) {
    return;
  }
  clearTimeout(existing);
  cleanupRetryTimers.delete(childSessionKey);
}

function scheduleDeferredCleanupRetry(params: DeleteSubagentSessionForCleanupParams): void {
  if (cleanupRetryTimers.has(params.childSessionKey)) {
    return;
  }
  const handle = setTimeout(() => {
    cleanupRetryTimers.delete(params.childSessionKey);
    // The retry outlives the request that deferred it; the timer still carries
    // that request's (now drained) work scope, whose cancellation would abort the
    // prepared descendant read. Run it as its own delayed Gateway work.
    void runWithGatewayDetachedWorkAdmission(
      () => deleteSubagentSessionForCleanup(params),
      "subagents:session-cleanup-retry",
    ).catch((error: unknown) => {
      if (isGatewayRestartDrainError(error)) {
        return;
      }
      log.warn(
        `[subagent-session-cleanup-retry-failed] child=${params.childSessionKey} error=${String(error)}`,
      );
    });
  }, DEFERRED_SESSION_CLEANUP_RETRY_MS);
  handle.unref();
  cleanupRetryTimers.set(params.childSessionKey, handle);
}

export function resetSubagentSessionCleanupForTests(): void {
  for (const handle of cleanupRetryTimers.values()) {
    clearTimeout(handle);
  }
  cleanupRetryTimers.clear();
}

async function runCleanupContinuationGuards(
  params: DeleteSubagentSessionForCleanupParams,
): Promise<"stale" | "deferred" | "clear"> {
  const [
    { hasLiveContinuationCustody },
    { failStagedPostCompactionDelegatesForCleanup },
    { countActiveDescendantRuns },
    { loadSubagentSessionEntry },
  ] = await Promise.all([
    import("../../../auto-reply/continuation/work-store.js"),
    import("../../../auto-reply/continuation/delegate-store-post-compaction.js"),
    import("./subagent-registry-read.js"),
    import("./subagent-session-reconciliation.js"),
  ]);
  if (params.isCurrent?.() === false) {
    return "stale";
  }
  // Live continuation work, an in-flight regular continuation delegate, or an
  // accepted child run that still uses this session as requester owns
  // same-session re-entry. Keep the child session entry until the remaining
  // work drains, then retry, so delete-mode child sessions do not leak after
  // cleanup bookkeeping finishes AND delayed bracket/tool delegates do not lose
  // the child's chain/requester state to deletion before they finish. The
  // delegate gate counts queued AND `running` (claimed) records; the registry
  // gate covers the post-accept window after the custody record handed off but
  // the spawned continuation still depends on this requester session.
  // Post-compaction records are failed below only when cleanup is actually
  // going to delete the child: if same-session re-entry is pending, the child
  // may still reach a future compaction seam.

  if (
    (await hasLiveContinuationCustody(params.childSessionKey)) ||
    // Scoped to the child's agent: a raw session key such as `global` names a different
    // session under every agent, and only this child's own descendants depend on it.
    (await countActiveDescendantRuns(params.childSessionKey, resolveSubagentChildAgentId(params))) >
      0
  ) {
    return "deferred";
  }
  const failedPostCompactionDelegates = await failStagedPostCompactionDelegatesForCleanup(
    params.childSessionKey,
    "Post-compaction delegate was staged by a delete-mode child session during cleanup; the completed child will not receive a future compaction seam.",
    // A reset successor reuses the child session key, so its staged delegates are not this
    // child's: only the recorded incarnation's are failed, and a replaced session is left
    // to the delete's CAS. A read that cannot complete keeps the cleanup.
    async () => {
      const live = await loadSubagentSessionEntry({
        childSessionKey: params.childSessionKey,
        childAgentId: resolveSubagentChildAgentId(params),
      }).catch(() => undefined);
      return (
        !live ||
        (live.sessionId === params.expectedSessionId &&
          live.lifecycleRevision === params.expectedLifecycleRevision)
      );
    },
  );
  if (failedPostCompactionDelegates > 0) {
    log.warn(
      `[subagent-session-cleanup-post-compaction-delegates-dropped] child=${params.childSessionKey} count=${failedPostCompactionDelegates}`,
    );
  }
  return "clear";
}

export async function deleteSubagentSessionForCleanup(
  params: DeleteSubagentSessionForCleanupParams,
): Promise<SubagentSessionCleanupOutcome> {
  const childAgentId = resolveSubagentChildAgentId(params);
  if (!childAgentId || !params.expectedSessionId || !params.expectedLifecycleRevision) {
    return "failed";
  }
  // The continuation guards read durable state. A run's finalizer can call this while its
  // Gateway closes, and upstream requires that cleanup to settle before the Gateway
  // retires, so the reads must not inherit the closing request's work scope. A guard that
  // still fails is reported like a failed delete: onError, deferred retry, "failed".
  // A caller that prepares its own dispatch owns the retry and the dispatch marker, so the
  // retry timer here serves only callers without one.
  const retriesHere = params.prepareCurrent === undefined;
  let guard: "stale" | "deferred" | "clear";
  try {
    guard = await runOutsideAsyncWorkScope(() => runCleanupContinuationGuards(params));
  } catch (error) {
    log.warn(
      `[subagent-session-cleanup-guard-failed] child=${params.childSessionKey} error=${error instanceof Error ? error.message : String(error)}`,
    );
    params.onError?.(error, false);
    if (retriesHere) {
      scheduleDeferredCleanupRetry(params);
    }
    return "failed";
  }
  if (guard === "stale") {
    // Reported as the dispatch's own owner check would, without a retry for an owner
    // that cannot become current again.
    params.onError?.(new Error("subagent cleanup owner is no longer current"), false);
    return "failed";
  }
  if (guard === "deferred") {
    if (retriesHere) {
      scheduleDeferredCleanupRetry(params);
    }
    return "deferred";
  }

  clearDeferredCleanupRetry(params.childSessionKey);
  const { prepareCurrent, isCurrent } = params;
  let dispatchStarted = false;
  const cleanupParams: SessionsDeleteParams = {
    key: params.childSessionKey,
    agentId: childAgentId,
    deleteTranscript: params.deleteTranscript ?? true,
    emitLifecycleHooks: params.emitLifecycleHooks ?? params.spawnMode === "session",
    expectedSessionId: params.expectedSessionId,
    expectedLifecycleRevision: params.expectedLifecycleRevision,
  };
  const assertCurrent = () => {
    if (isCurrent?.() === false) {
      if (prepareCurrent && !dispatchStarted) {
        throw new SubagentSessionCleanupDeferredError("subagent cleanup dispatch declined");
      }
      throw new Error("subagent cleanup owner is no longer current");
    }
  };
  const prepareDispatchCurrent = prepareCurrent
    ? async () => {
        if (!(await prepareCurrent())) {
          if (!dispatchStarted) {
            throw new SubagentSessionCleanupDeferredError("subagent cleanup preparation declined");
          }
          throw new Error("subagent cleanup owner is no longer current");
        }
      }
    : undefined;
  try {
    const run = async () => {
      assertCurrent();
      const resolver = params.gatewayBinding?.resolveGatewayContext;
      if (resolver && isCurrent) {
        const owner = getCanonicalGatewayContextResolver(resolver);
        const context = owner?.();
        if (!owner || !context) {
          throw new Error("subagent cleanup Gateway owner is no longer current");
        }
        if (!context.localEmbedded) {
          const lifetime = getGatewayContextLifetime(owner).signal;
          const assertOwner = () => {
            lifetime.throwIfAborted();
            if (owner() !== context) {
              throw new Error("subagent cleanup Gateway owner is no longer current");
            }
            assertCurrent();
          };
          return context.trackExecution(async () => {
            assertOwner();
            const {
              value: { deleteGatewaySession },
            } = await prepareGatewayLifecycleDispatch({
              method: "sessions.delete",
              timeoutMs: params.timeoutMs ?? 10_000,
              signal: lifetime,
              prepare: async () => {
                await prepareDispatchCurrent?.();
                return await loadSubagentSessionCleanupRuntime();
              },
            });
            assertOwner();
            dispatchStarted = true;
            params.onDispatch?.();
            const result = await deleteGatewaySession({
              params: cleanupParams,
              client: null,
              context,
              assertCurrent: assertOwner,
              ...(params.expectedSessionMutationTarget
                ? { expectedSessionMutationTarget: params.expectedSessionMutationTarget }
                : {}),
            });
            if (!result.ok) {
              throw new GatewayClientRequestError(result.error);
            }
          });
        }
      }
      return params.callGateway({
        method: "sessions.delete",
        params: cleanupParams,
        timeoutMs: params.timeoutMs ?? 10_000,
        ...(prepareDispatchCurrent ? { prepareDispatchCurrent } : {}),
        onDispatch: () => {
          dispatchStarted = true;
          params.onDispatch?.();
        },
        ...(isCurrent ? { assertDispatchCurrent: assertCurrent } : {}),
        ...(params.expectedSessionMutationTarget
          ? { expectedSessionMutationTarget: params.expectedSessionMutationTarget }
          : {}),
      });
    };
    await runOutsideAdmittedTurnScopes(() =>
      runWithSessionControllerCleanup(() =>
        params.gatewayBinding
          ? withPluginRuntimeGatewayContextResolver(
              params.gatewayBinding.resolveGatewayContext,
              run,
            )
          : run(),
      ),
    );
    return "deleted";
  } catch (error) {
    if (error instanceof SubagentSessionCleanupDeferredError) {
      return "deferred";
    }
    if (
      isSessionLifecycleChangedGatewayError(error) ||
      (params.expectedSessionMutationTarget &&
        error instanceof GatewayClientRequestError &&
        error.gatewayCode === "INVALID_REQUEST" &&
        isRecord(error.details) &&
        error.details.code === "SESSION_MUTATION_AUTHORIZATION_CHANGED")
    ) {
      return "changed";
    }
    const deleteFailureRetries =
      params.deleteFailureRetries ?? DEFAULT_SESSION_CLEANUP_DELETE_FAILURE_RETRIES;
    log.warn(
      `[subagent-session-cleanup-delete-failed] child=${params.childSessionKey} retriesRemaining=${deleteFailureRetries} error=${error instanceof Error ? error.message : String(error)}`,
    );
    params.onError?.(error, dispatchStarted);
    if (retriesHere && deleteFailureRetries > 0) {
      scheduleDeferredCleanupRetry({
        ...params,
        deleteFailureRetries: deleteFailureRetries - 1,
      });
    }
    return "failed";
  }
}
