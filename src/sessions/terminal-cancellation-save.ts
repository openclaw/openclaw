import { AsyncLocalStorage } from "node:async_hooks";
import type { SessionEntryPatchOperation } from "../config/sessions/session-entry-patch-operation.js";
import type { CapturedSessionEntryReadSource } from "../config/sessions/session-entry-read-source.types.js";
import type { LifecycleEventLike } from "../config/sessions/session-run-lifecycle-projection.js";
import {
  bindTerminalCancellationTarget,
  type RpcCancellationOwner,
} from "../config/sessions/terminal-cancellation-handoff.js";
import { isUnsharedTerminalTarget } from "../config/sessions/terminal-cancellation-preimage.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
import {
  claimAgentRunContext,
  getAgentRunContext,
  getAgentRunLifecycleGeneration,
  releaseAgentRunContext,
} from "../infra/agent-run-registry.js";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import { getGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  isRpcSourceExecuting,
  type RpcSourceRef,
} from "./session-controller.rpc-sources.js";
import { findSessionControllerEntries } from "./session-controller.state.js";
import { parseCronRunScopeSuffix } from "./session-key-utils.js";

type RpcCancellationPublication = {
  owner: RpcCancellationOwner;
  initialReadSource: CapturedSessionEntryReadSource | undefined;
  isReplaySuperseded(): boolean;
  event?: object;
  persistence?: Promise<void>;
};
const publishing = new AsyncLocalStorage<RpcCancellationPublication>();
type ReceiptIdentity = Readonly<{ sessionId: string; lifecycleRevision: string }>;
const receiptIdentities = new WeakMap<object, ReceiptIdentity>();

export function getTerminalCancellationReceiptIdentity(event: object): ReceiptIdentity | undefined {
  return receiptIdentities.get(event);
}

function getProjectingRpcCancellationSource(ref: RpcSourceRef, runId: string) {
  if (
    !getDatabaseEngineInput("agent") ||
    !isRpcSourceExecuting(ref) ||
    ref.input.protocolRunId !== runId
  ) {
    return undefined;
  }
  const claim = ref.input.claim;
  const operation = claim?.operation;
  const context = getAgentRunContext(runId);
  const lifecycleGeneration = getRpcSourceLifecycleGeneration(ref);
  const id = getRpcSourceIdentity(ref);
  const gateway = getGatewayContextResolver(ref.input);
  if (
    !claim ||
    !operation ||
    !context ||
    context.projectSessionLifecycle === false ||
    !lifecycleGeneration ||
    context.lifecycleGeneration !== lifecycleGeneration ||
    !id.agentId ||
    !id.sessionId ||
    !id.storePath ||
    !id.sessionKey.startsWith(`agent:${id.agentId}:`) ||
    isIncognitoSessionKey(id.sessionKey) ||
    parseCronRunScopeSuffix(id.sessionKey).runId !== undefined ||
    context.sessionKey !== id.sessionKey ||
    context.sessionId !== id.sessionId ||
    context.agentId !== id.agentId ||
    getRpcSourceForGateway(runId, gateway) !== ref
  ) {
    return undefined;
  }
  return {
    claim,
    operation,
    context,
    lifecycleGeneration,
    gateway,
    id: {
      sessionId: id.sessionId,
      sessionKey: id.sessionKey,
      agentId: id.agentId,
      storePath: id.storePath,
    },
  };
}

// A successful lookup cannot drop the durable target of an executing, projecting
// RPC cancellation. This does not require a revision on a matching legacy row.
export function requiresRpcCancellationInitialTarget(ref: RpcSourceRef, runId: string): boolean {
  return getProjectingRpcCancellationSource(ref, runId) !== undefined;
}

export function captureRpcCancellationPublication(
  ref: RpcSourceRef,
  runId: string,
  revision: string | undefined,
  initialReadSource?: CapturedSessionEntryReadSource,
) {
  if (!revision) {
    return undefined;
  }
  const source = getProjectingRpcCancellationSource(ref, runId);
  if (!source) {
    return undefined;
  }
  const { claim, operation, context, lifecycleGeneration, id, gateway } = source;
  const owner: RpcCancellationOwner = {
    runId,
    sessionId: id.sessionId,
    sessionKey: id.sessionKey,
    agentId: id.agentId,
    path: id.storePath,
    lifecycleGeneration,
    lifecycleRevision: revision,
    assertCurrent() {
      const current = getRpcSourceIdentity(ref);
      const lost = (reason: string) =>
        new Error("Terminal cancellation lost its run or session owner: " + reason);
      if (
        getAgentRunLifecycleGeneration() !== lifecycleGeneration ||
        context.lifecycleGeneration !== lifecycleGeneration
      ) {
        throw lost("lifecycle generation changed");
      }
      const registered = getAgentRunContext(runId);
      if (registered !== context) {
        throw lost(registered ? "run context replaced" : "run context retired");
      }
      if (
        context.sessionId !== id.sessionId ||
        context.sessionKey !== id.sessionKey ||
        context.agentId !== id.agentId
      ) {
        throw lost("run target changed");
      }
      if (ref.input.protocolRunId !== runId || getRpcSourceForGateway(runId, gateway) !== ref) {
        throw lost("RPC registration changed");
      }
      if (ref.input.claim !== claim || claim.operation !== operation) {
        throw lost("operation claim changed");
      }
      if (getRpcSourceLifecycleGeneration(ref) !== lifecycleGeneration) {
        throw lost("RPC generation changed");
      }
      if (!ref.input.abortSignal.aborted) {
        throw lost("cancellation signal missing");
      }
      if (
        current.sessionId !== id.sessionId ||
        current.sessionKey !== id.sessionKey ||
        current.agentId !== id.agentId ||
        current.storePath !== id.storePath
      ) {
        throw lost("session target changed");
      }
    },
  };
  const isReplaySuperseded = () => {
    if (
      getAgentRunLifecycleGeneration() !== lifecycleGeneration ||
      context.lifecycleGeneration !== lifecycleGeneration
    ) {
      throw new Error("Terminal cancellation replay lost its lifecycle generation");
    }
    if (!ref.input.abortSignal.aborted) {
      throw new Error("Terminal cancellation replay has no cancellation signal");
    }
    const registered = getAgentRunContext(runId);
    const currentRpc = getRpcSourceForGateway(runId, gateway);
    const controllerReplaced = findSessionControllerEntries(id.sessionKey, ref.input.target).some(
      (entry) => entry.active !== undefined && entry.active !== operation,
    );
    const sourceGeneration = getRpcSourceLifecycleGeneration(ref);
    const current = getRpcSourceIdentity(ref);
    return (
      (registered && registered !== context) ||
      (currentRpc && currentRpc !== ref) ||
      (sourceGeneration !== undefined && sourceGeneration !== lifecycleGeneration) ||
      controllerReplaced ||
      (ref.input.claim && ref.input.claim !== claim) ||
      (claim.operation && claim.operation !== operation) ||
      ref.input.protocolRunId !== runId ||
      context.sessionKey !== id.sessionKey ||
      context.sessionId !== id.sessionId ||
      context.agentId !== id.agentId ||
      current.agentId !== id.agentId ||
      current.sessionKey !== id.sessionKey ||
      current.sessionId !== id.sessionId ||
      current.storePath !== id.storePath
    );
  };
  const publication: RpcCancellationPublication = { owner, initialReadSource, isReplaySuperseded };
  return (publish: () => void) => {
    const saveClaim =
      getAgentRunLifecycleGeneration() === lifecycleGeneration &&
      getAgentRunContext(runId) === context
        ? claimAgentRunContext(runId, { lifecycleGeneration }, { trackOwner: true })
        : undefined;
    const release = () => releaseAgentRunContext(runId, saveClaim);
    try {
      publishing.run(publication, publish);
    } finally {
      if (publication.persistence) {
        void publication.persistence.then(release, release);
      } else {
        release();
      }
    }
    if (publication.persistence) {
      return publication.persistence;
    }
    const missing = Promise.reject<void>(
      new Error("Reserved RPC cancellation has no primary persistence receipt"),
    );
    void missing.catch(() => {});
    return missing;
  };
}

export function isPostgresStopSettlement(event: LifecycleEventLike): boolean {
  return (
    event.data?.phase === "error" &&
    event.data.executionSettled === true &&
    event.data.stopReason === "stop" &&
    Boolean(getDatabaseEngineInput("agent"))
  );
}

// Identifies this publisher's definitive event only. No write authority is
// transferred to observers; they may wait for that event's primary save.
export function isCapturedRpcCancellationEvent(event: {
  runId?: string;
  sessionId?: string;
  sessionKey?: string;
  agentId?: string;
  lifecycleGeneration?: string;
  stream?: string;
  data?: Record<string, unknown>;
}): boolean {
  const owner = publishing.getStore()?.owner;
  return (
    owner !== undefined &&
    event.stream === "lifecycle" &&
    event.data?.phase === "end" &&
    event.data.status === "cancelled" &&
    event.data.aborted === true &&
    event.data.stopReason === "rpc" &&
    event.runId === owner.runId &&
    event.sessionId === owner.sessionId &&
    event.sessionKey === owner.sessionKey &&
    event.agentId === owner.agentId &&
    event.lifecycleGeneration === owner.lifecycleGeneration
  );
}

export function bindRpcCancellationPersistence(
  event: Parameters<typeof isCapturedRpcCancellationEvent>[0],
  persistence: Promise<void>,
): boolean {
  const publication = publishing.getStore();
  if (!publication || !isCapturedRpcCancellationEvent(event)) {
    return false;
  }
  if (publication.persistence) {
    return publication.event === event && publication.persistence === persistence;
  }
  publication.event = event;
  publication.persistence = persistence;
  receiptIdentities.set(
    event,
    Object.freeze({
      sessionId: publication.owner.sessionId,
      lifecycleRevision: publication.owner.lifecycleRevision,
    }),
  );
  return true;
}

export function captureTerminalCancellationReplayCheck(event: object): () => boolean {
  const publication = publishing.getStore();
  if (!publication || publication.event !== event) {
    throw new Error("Terminal cancellation replay has no matching publication");
  }
  return () => publication.isReplaySuperseded();
}

export function captureTerminalCancellationTarget(
  event: {
    runId?: string;
    sessionId?: string;
    lifecycleGeneration?: string;
    data?: { phase?: unknown; status?: unknown; aborted?: unknown; stopReason?: unknown };
  },
  selection: {
    agentId: string;
    canonicalKey: string;
    storeKeys: readonly string[];
    capturedReadSource?: CapturedSessionEntryReadSource;
    entry?: SessionEntry;
  },
) {
  const publication = publishing.getStore();
  const owner = publication?.owner,
    source = selection.capturedReadSource,
    entry = selection.entry;
  const original = publication?.initialReadSource;
  if (
    !owner ||
    !source ||
    !original?.databaseIdentity ||
    !original.databaseBirthtime ||
    original.databaseIdentity !== source.databaseIdentity ||
    original.databaseBirthtime !== source.databaseBirthtime ||
    original.path !== source.path ||
    original.agentId !== source.agentId ||
    !entry ||
    source.path !== owner.path ||
    source.agentId !== owner.agentId ||
    selection.agentId !== owner.agentId ||
    selection.canonicalKey !== owner.sessionKey ||
    !selection.storeKeys.includes(owner.sessionKey) ||
    event.runId !== owner.runId ||
    event.sessionId !== owner.sessionId ||
    event.lifecycleGeneration !== owner.lifecycleGeneration ||
    event.data?.phase !== "end" ||
    event.data.status !== "cancelled" ||
    event.data.aborted !== true ||
    event.data.stopReason !== "rpc"
  ) {
    return undefined;
  }
  owner.assertCurrent();
  if (
    entry.sessionId !== owner.sessionId ||
    entry.lifecycleRevision !== owner.lifecycleRevision ||
    entry.activeWriterRunId !== owner.runId ||
    entry.lifecycleRunId !== owner.runId
  ) {
    throw new Error("Terminal cancellation target changed before selection");
  }
  const allowSessionWrite = selection.storeKeys.length === 1 && isUnsharedTerminalTarget(entry);
  return (
    operation: SessionEntryPatchOperation,
    readOriginalActivity: () => Promise<number | undefined>,
    options?: { allowSessionWrite?: false; deletionGuard?: () => void },
  ) => {
    if (
      operation.kind !== "lifecycle" ||
      operation.lifecycle.event.data !== event.data ||
      operation.lifecycle.event.runId !== owner.runId ||
      operation.lifecycle.event.sessionId !== owner.sessionId ||
      operation.lifecycle.lifecycleRevision !== owner.lifecycleRevision
    ) {
      throw new Error("Terminal cancellation operation differs from its reserved event");
    }
    const deletionGuard = options?.deletionGuard;
    bindTerminalCancellationTarget(operation, {
      ...owner,
      ...(deletionGuard
        ? {
            assertCurrent() {
              deletionGuard();
              if (publication.isReplaySuperseded()) {
                throw new Error("Terminal cancellation replay lost its RPC owner");
              }
            },
          }
        : {}),
      source: original,
      readOriginalActivity,
      allowSessionWrite: allowSessionWrite ? options?.allowSessionWrite : false,
    });
  };
}
