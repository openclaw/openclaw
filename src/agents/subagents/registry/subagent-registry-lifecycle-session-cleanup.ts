import { assertCapturedSessionEntryReadSource } from "../../../config/sessions/session-entry-read-source.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { isSessionRunActive } from "../../../sessions/session-controller.queries.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import { loadRequesterSessionEntry } from "../announce/subagent-announce-delivery.runtime.js";
import {
  resolveSubagentChildAgentId,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import { ensureDeliveryState, loadPendingFinalDeliveryPayload } from "./subagent-delivery-state.js";
import { resolveAnnounceRetryDelayMs } from "./subagent-registry-helpers.js";
import { scheduleResumeSubagentRun } from "./subagent-registry-lifecycle-cleanup.js";
import type { SubagentLifecycleAnnounceCleanupContext } from "./subagent-registry-lifecycle-context.js";
import { buildSafeLifecycleErrorMeta } from "./subagent-registry-lifecycle-log.js";
import { commitSubagentLifecycleMutation } from "./subagent-registry-lifecycle-persistence.js";
import { getCurrentSubagentRunOwner } from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  assertSubagentRegistryWriteOutcomeKnown,
} from "./subagent-registry-persistence.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";
import {
  deleteSubagentSessionForCleanup,
  isSubagentSessionIdleForCleanup,
} from "./subagent-session-cleanup.js";

export function createSubagentChildSessionCleanup(
  context: SubagentLifecycleAnnounceCleanupContext,
  observedEntry: SubagentRunRecord,
  cleanupGeneration: number | undefined,
  stateContext: OpenClawStateWorkerContext,
) {
  const params = context.options;
  let entry = getCurrentSubagentRunOwner(params.runs, observedEntry) ?? observedEntry;
  let runId = entry.runId;
  const cleanup = entry.cleanup;
  const runtimeKey = getSubagentRunRuntimeKey(entry);
  let suppressSessionEffects = !context.sessionEffectsHostCurrent(entry);
  const isAttemptCurrent = () =>
    getCurrentSubagentRunOwner(params.runs, entry) !== undefined &&
    (cleanupGeneration === undefined
      ? context.isCleanupOwnerCurrent(entry)
      : context.isCleanupAttemptCurrent(entry, cleanupGeneration));
  const assertPersistenceCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(stateContext);
    const current = getCurrentSubagentRunOwner(params.runs, entry);
    assertSubagentRegistryWriteOutcomeKnown([current?.runId ?? runId], stateContext.admission);
  };
  const assertCurrent = () => {
    assertPersistenceCurrent();
    if (
      cleanupGeneration !== undefined &&
      !context.isCleanupGenerationCurrent(entry, cleanupGeneration)
    ) {
      throw new Error("Subagent cleanup generation changed before persistence.");
    }
    const current = getCurrentSubagentRunOwner(params.runs, entry);
    if (current) {
      entry = current;
      runId = current.runId;
    }
  };
  const commit = async (
    mutate: (draft: SubagentRunRecord) => void | false,
    onPublished?: () => void,
  ) => {
    entry = await commitSubagentLifecycleMutation(context, {
      entry,
      stateContext,
      mutate,
      assertCurrent,
      onPublished,
    });
  };
  const suppressChildSessionEffects = async () => {
    suppressSessionEffects = true;
    await commit((draft) => {
      if (draft.execution.suppressSessionEffects === true) {
        return false;
      }
      draft.execution.suppressSessionEffects = true;
      return undefined;
    });
  };
  const childSessionEffectsAllowed = () => {
    assertCurrent();
    if (!suppressSessionEffects && !context.sessionEffectsHostCurrent(entry)) {
      suppressSessionEffects = true;
    }
    return !suppressSessionEffects && isAttemptCurrent();
  };
  const prepareChildSessionEffects = async () => {
    assertCurrent();
    const suppress = !suppressSessionEffects && (await context.shouldSuppressSessionEffects(entry));
    assertPersistenceCurrent();
    if (!isAttemptCurrent()) {
      return false;
    }
    if (suppress || suppressSessionEffects) {
      await suppressChildSessionEffects();
    }
    return childSessionEffectsAllowed();
  };
  const deferChildDeletion = async (insertedMarker?: number) => {
    await commit(
      (draft) => {
        draft.cleanupHandled = false;
        if (insertedMarker !== undefined && draft.deleteCleanupDispatchedAt === insertedMarker) {
          draft.deleteCleanupDispatchedAt = undefined;
        }
      },
      () => params.resumedRuns.delete(runtimeKey),
    );
    scheduleResumeSubagentRun(
      context,
      entry,
      resolveAnnounceRetryDelayMs(1),
      cleanupGeneration,
      stateContext,
    );
    return false;
  };
  const cleanupChildSession = async () => {
    if (cleanup === "delete" && (await prepareChildSessionEffects())) {
      const childAgentId = resolveSubagentChildAgentId(entry);
      const currentSession = await loadRequesterSessionEntry(entry.childSessionKey, childAgentId);
      if (await prepareChildSessionEffects()) {
        const sameAgent = currentSession.agentId === childAgentId;
        let capturedCleanup = context.childSessionCleanupSources.get(runtimeKey);
        if (sameAgent && capturedCleanup) {
          if (!currentSession.source) {
            throw new Error("Cannot verify the captured child cleanup database.");
          }
          if (
            capturedCleanup.sessionKey !== currentSession.canonicalKey ||
            capturedCleanup.source.agentId !== currentSession.source.agentId ||
            capturedCleanup.source.databaseIdentity !== currentSession.source.databaseIdentity ||
            capturedCleanup.source.databaseBirthtime !== currentSession.source.databaseBirthtime
          ) {
            await suppressChildSessionEffects();
            return true;
          }
        }
        if (
          sameAgent &&
          capturedCleanup?.deleted === true &&
          !currentSession.entry &&
          capturedCleanup.sessionIdentity.sessionId === entry.childSessionIdentity?.sessionId &&
          capturedCleanup.sessionIdentity.lifecycleRevision ===
            entry.childSessionIdentity?.lifecycleRevision
        ) {
          // Only this process's successful deletion can confirm absence after bookkeeping retries.
          assertCapturedSessionEntryReadSource(capturedCleanup.source);
          return true;
        }
        const childAuthority = resolveSubagentChildAuthority(
          entry,
          sameAgent ? (currentSession.entry ?? null) : null,
        );
        if (childAuthority.status !== "verified") {
          await suppressChildSessionEffects();
        } else {
          const sessionId = childAuthority.sessionIdentity.sessionId;
          if (
            capturedCleanup &&
            (capturedCleanup.sessionIdentity.sessionId !== sessionId ||
              capturedCleanup.sessionIdentity.lifecycleRevision !==
                childAuthority.sessionIdentity.lifecycleRevision)
          ) {
            await suppressChildSessionEffects();
            return true;
          }
          if (!capturedCleanup && currentSession.source) {
            capturedCleanup = {
              source: currentSession.source,
              sessionKey: currentSession.canonicalKey,
              sessionIdentity: childAuthority.sessionIdentity,
            };
            context.childSessionCleanupSources.set(runtimeKey, capturedCleanup);
          }
          const admittedSource = capturedCleanup?.source;
          const deletionCurrent = () => {
            if (!childSessionEffectsAllowed()) {
              return false;
            }
            if (admittedSource) {
              assertCapturedSessionEntryReadSource(admittedSource);
            }
            return isSubagentSessionIdleForCleanup({
              sessionId,
              childSessionKey: entry.childSessionKey,
            });
          };
          const prepareDeletion = async () => {
            if (!(await prepareChildSessionEffects()) || isSessionRunActive(sessionId)) {
              return false;
            }
            const pending = await params.countPendingDescendantRuns(
              entry.childSessionKey,
              assertCurrent,
            );
            return deletionCurrent() && pending === 0;
          };
          if (!(await prepareDeletion())) {
            if (childSessionEffectsAllowed()) {
              return deferChildDeletion();
            }
            return true;
          }
          let insertedMarker: number | undefined;
          await commit((draft) => {
            if (
              draft.completion?.required === true &&
              draft.delivery?.status !== "delivered" &&
              draft.delivery?.status !== "failed" &&
              draft.delivery?.status !== "discarded" &&
              draft.delivery?.status !== "not_required"
            ) {
              const delivery = ensureDeliveryState(draft);
              delivery.createdAt ??= Date.now();
              delivery.payload = loadPendingFinalDeliveryPayload(draft);
            }
            if (draft.deleteCleanupDispatchedAt === undefined) {
              insertedMarker = Date.now();
              draft.deleteCleanupDispatchedAt = insertedMarker;
            }
          });
          let cleanupError: unknown;
          let cleanupDispatched = false;
          const sessionCleanup = await deleteSubagentSessionForCleanup({
            callGateway: params.callGateway,
            gatewayBinding: { resolveGatewayContext: getGatewayContextResolver(entry) },
            isCurrent: deletionCurrent,
            prepareCurrent: prepareDeletion,
            childSessionKey: entry.childSessionKey,
            childAgentId: childAuthority.childAgentId,
            spawnMode: entry.spawnMode,
            expectedSessionId: childAuthority.sessionIdentity.sessionId,
            expectedLifecycleRevision: childAuthority.sessionIdentity.lifecycleRevision,
            ...(capturedCleanup
              ? {
                  expectedSessionMutationTarget: {
                    agentId: childAuthority.childAgentId,
                    sessionKey: capturedCleanup.sessionKey,
                    storePath: capturedCleanup.source.path,
                    sessionId,
                  },
                }
              : {}),
            onError: (error, requestDispatched) => {
              cleanupError = error;
              cleanupDispatched = requestDispatched;
              params.warn("sessions.delete failed during subagent cleanup", {
                error: buildSafeLifecycleErrorMeta(error),
                runId,
                childSessionKey: entry.childSessionKey,
              });
            },
          });
          if (sessionCleanup === "deferred") {
            return deferChildDeletion(insertedMarker);
          }
          if (sessionCleanup === "failed") {
            if (insertedMarker !== undefined && !cleanupDispatched) {
              await commit((draft) => {
                if (draft.deleteCleanupDispatchedAt !== insertedMarker) {
                  return false;
                }
                draft.deleteCleanupDispatchedAt = undefined;
                return undefined;
              });
            }
            throw cleanupError instanceof Error
              ? cleanupError
              : new Error("subagent session cleanup did not complete", { cause: cleanupError });
          }
          if (sessionCleanup === "changed") {
            await suppressChildSessionEffects();
          } else if (capturedCleanup) {
            context.childSessionCleanupSources.set(runtimeKey, {
              ...capturedCleanup,
              deleted: true,
            });
          }
        }
      }
    }
    return true;
  };
  return {
    get suppressSessionEffects() {
      return suppressSessionEffects;
    },
    childSessionEffectsAllowed,
    prepareChildSessionEffects,
    cleanupChildSession,
  };
}
