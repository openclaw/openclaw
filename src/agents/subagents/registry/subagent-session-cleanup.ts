import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { GatewayClientRequestError } from "../../../../packages/gateway-client/src/request-error.js";
import type { SessionsDeleteParams } from "../../../../packages/gateway-protocol/src/index.js";
import { runOutsideAdmittedTurnScopes } from "../../../auto-reply/reply/queue/drain-admission-scope.js";
import { isSessionLifecycleChangedGatewayError } from "../../../config/sessions/lifecycle.js";
import { assertCapturedSessionEntryReadSource } from "../../../config/sessions/session-entry-read-source.js";
import type { CapturedSessionEntryReadSource } from "../../../config/sessions/session-entry-read-source.types.js";
import { resolvePhysicalSessionStorePath } from "../../../config/sessions/session-store-path.js";
import { prepareGatewayLifecycleDispatch } from "../../../gateway/server-lifecycle-runtime-context.js";
import type { GatewayContextResolver } from "../../../gateway/server-methods/types.js";
import type { ExpectedSessionMutationTarget } from "../../../gateway/session-sharing-authorization.js";
import { resolveSessionStoreKey } from "../../../gateway/session-store-key.js";
import {
  getCanonicalGatewayContextResolver,
  getGatewayContextLifetime,
  withPluginRuntimeGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import { runWithSessionControllerCleanup } from "../../../sessions/session-controller.owner-context.js";
import { resolveActiveSessionRunId } from "../../../sessions/session-controller.queries.js";
import {
  captureSessionTarget,
  type SessionTarget,
} from "../../../sessions/session-controller.target.js";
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
  sessionTarget: SessionTarget;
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
      sessionTarget: SessionTarget;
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
  const storeScope = currentSession.source?.path ?? currentSession.storePath;
  if (!storeScope) {
    return { status: "changed" };
  }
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
      captured.sessionIdentity.sessionId === entry.childSessionIdentity?.sessionId &&
      captured.sessionIdentity.lifecycleRevision === entry.childSessionIdentity?.lifecycleRevision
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
  if (
    captured &&
    (captured.sessionIdentity.sessionId !== authority.sessionIdentity.sessionId ||
      captured.sessionIdentity.lifecycleRevision !== authority.sessionIdentity.lifecycleRevision)
  ) {
    return { status: "changed" };
  }
  if (!captured) {
    captured = {
      source: currentSession.source,
      agentId: authority.childAgentId,
      sessionKey: canonicalKey,
      sessionTarget: captureSessionTarget({
        storeScope,
        physicalPaths: (storePath, agentId) => [
          resolvePhysicalSessionStorePath({ storePath, agentId }, currentSession.cfg),
        ],
        sessionKey: canonicalKey,
        aliases: [entry.childSessionKey],
        agentId: authority.childAgentId,
        incarnation: authority.sessionIdentity.sessionId,
      }),
      sessionIdentity: authority.sessionIdentity,
    };
    sources.set(key, captured);
  }
  const selected = captured;
  return {
    status: "ready",
    childAgentId: authority.childAgentId,
    childSessionKey: selected.sessionKey,
    sessionTarget: selected.sessionTarget,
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
  sessionTarget: SessionTarget;
  childSessionKey: string;
  childAgentId: string;
}): boolean {
  return (
    !resolveActiveSessionRunId(params.childSessionKey, params.sessionTarget) &&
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

export async function deleteSubagentSessionForCleanup(params: {
  callGateway: CallGateway;
  gatewayBinding?: { resolveGatewayContext: GatewayContextResolver | undefined };
  prepareCurrent?: () => Promise<boolean>;
  isCurrent?: () => boolean;
  childSessionKey: string;
  childAgentId?: string;
  spawnMode?: SpawnSubagentMode;
  emitLifecycleHooks?: boolean;
  deleteTranscript?: boolean;
  expectedSessionId?: string;
  expectedLifecycleRevision?: string;
  expectedSessionMutationTarget?: ExpectedSessionMutationTarget;
  timeoutMs?: number;
  onError?: (error: unknown, requestDispatched: boolean) => void;
  onDispatch?: () => void;
}): Promise<SubagentSessionCleanupOutcome> {
  const childAgentId = resolveSubagentChildAgentId(params);
  if (!childAgentId || !params.expectedSessionId || !params.expectedLifecycleRevision) {
    return "failed";
  }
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
    params.onError?.(error, dispatchStarted);
    return "failed";
  }
}
