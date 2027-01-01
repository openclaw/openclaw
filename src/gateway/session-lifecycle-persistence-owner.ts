import { WorkerTaskQueueAbortError } from "@openclaw/worker-runtime";
import { isDefinitiveRunLifecycle } from "../agents/agent-run-terminal-outcome.js";
import { getRuntimeConfig } from "../config/io.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import type { AgentEventRuntimePayload } from "../infra/agent-events.js";
import { createAgentRunStaleLifecycleError } from "../infra/agent-lifecycle-error.js";
import { getAgentRunContextOwnerStatus } from "../infra/agent-run-registry.js";
import type { CapturedAgentRunTerminalWriteContext } from "../infra/agent-run-terminal-writes.js";
import { measureDiagnosticsTimelineSpan } from "../infra/diagnostics-timeline.js";
import { runWithRetainedGatewayRootWork } from "../process/gateway-work-admission.js";
import { AsyncWorkScope, runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import {
  captureSessionLifecycleContext,
  prepareGatewaySessionLifecycleEvent,
  type persistGatewaySessionLifecycleEvent,
} from "./session-lifecycle-state.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";

type LifecyclePersistenceParams = Parameters<typeof persistGatewaySessionLifecycleEvent>[0];
type LifecyclePersistenceAuthority = {
  claimId: string;
  lifecycleGeneration: string;
  runId: string;
};
type ObservedLifecyclePersistenceParams = Omit<
  LifecyclePersistenceParams,
  "assertCommitAllowed" | "event"
> & {
  authority?: LifecyclePersistenceAuthority;
  queuedCancellation?: boolean;
  writeContext?: CapturedAgentRunTerminalWriteContext;
  event: AgentEventRuntimePayload;
};

function assertLifecycleAuthority(authority: LifecyclePersistenceAuthority): void {
  if (
    getAgentRunContextOwnerStatus(
      authority.runId,
      authority.claimId,
      authority.lifecycleGeneration,
    ) !== "active"
  ) {
    throw createAgentRunStaleLifecycleError();
  }
}

function lifecycleEventAuthority(
  event: LifecyclePersistenceParams["event"],
): LifecyclePersistenceAuthority | undefined {
  return event.contextClaimId && event.lifecycleGeneration && event.runId
    ? {
        claimId: event.contextClaimId,
        lifecycleGeneration: event.lifecycleGeneration,
        runId: event.runId,
      }
    : undefined;
}

export function createSessionLifecyclePersistenceOwner() {
  let prepared = new WeakMap<LifecyclePersistenceParams["event"], Promise<void>>();
  const work = new AsyncWorkScope();
  const pendingBySession = new Map<string, { promise: Promise<void>; promote?: AbortController }>();
  let closing = false;
  const track = (persist: () => Promise<void>) => {
    if (closing) {
      return Promise.reject(createAgentRunStaleLifecycleError());
    }
    return runWithRetainedGatewayRootWork(() =>
      runOutsideAsyncWorkScope(() => work.track(persist)),
    );
  };
  const enqueue = (params: LifecyclePersistenceParams) => {
    const cfg = getRuntimeConfig();
    const target = resolveSessionStoreIdentity({
      cfg,
      sessionKey: params.sessionKey,
      agentId: params.agentId,
    });
    const context = captureSessionLifecycleContext(params, cfg);
    const key = JSON.stringify([target.agentId, target.canonicalKey]);
    const previous = pendingBySession.get(key);
    const stopping = params.stopRequested;
    const promote = stopping ? undefined : (previous?.promote ?? new AbortController());
    const persist = () => prepareGatewaySessionLifecycleEvent(params, context, promote?.signal)();
    const promise = previous
      ? measureDiagnosticsTimelineSpan("gateway.session_lifecycle.fifo", () => previous.promise, {
          config: cfg,
          attributes: { runId: params.event.runId ?? null },
          omitErrorMessage: true,
        }).then(persist, persist)
      : persist();
    pendingBySession.set(key, { promise, promote });
    if (stopping) {
      previous?.promote?.abort(
        new WorkerTaskQueueAbortError("Stop is waiting for this session read"),
      );
    }
    const release = () => {
      if (pendingBySession.get(key)?.promise === promise) {
        pendingBySession.delete(key);
      }
    };
    void promise.then(release, release);
    return promise;
  };

  const observe = (params: ObservedLifecyclePersistenceParams) => {
    const existing = prepared.get(params.event);
    if (existing) {
      return existing;
    }
    if (closing) {
      return Promise.reject(createAgentRunStaleLifecycleError());
    }
    if (
      params.queuedCancellation &&
      params.event.data.phase === "end" &&
      params.event.data.executionStarted === false &&
      params.event.data.status === "cancelled"
    ) {
      const settled = Promise.resolve();
      prepared.set(params.event, settled);
      return settled;
    }
    const authority = params.authority;
    const persist = () =>
      enqueue({
        sessionKey: params.sessionKey,
        ...(params.stopRequested ? { stopRequested: true } : {}),
        ...(params.agentId ? { agentId: params.agentId } : {}),
        event: params.event,
        ...(params.clientRunId ? { clientRunId: params.clientRunId } : {}),
        ...(authority || params.writeContext
          ? {
              assertCommitAllowed: composeSessionSourceAssertion([
                authority ? () => assertLifecycleAuthority(authority) : undefined,
                params.writeContext?.assertCurrent,
              ]),
            }
          : {}),
      });
    const promise = track(() =>
      params.writeContext ? params.writeContext.run(persist) : persist(),
    );
    prepared.set(params.event, promise);
    return promise;
  };

  return {
    observe,
    persistAbort: (params: LifecyclePersistenceParams) => track(() => enqueue(params)),
    persist: (params: LifecyclePersistenceParams) => {
      const preparedPersistence = prepared.get(params.event);
      if (preparedPersistence) {
        return preparedPersistence;
      }
      if (isDefinitiveRunLifecycle({ phase: params.event.data?.phase, data: params.event.data })) {
        return Promise.reject(createAgentRunStaleLifecycleError());
      }
      const authority = lifecycleEventAuthority(params.event);
      return track(() =>
        enqueue({
          ...params,
          ...(authority
            ? {
                assertCommitAllowed: composeSessionSourceAssertion([
                  () => assertLifecycleAuthority(authority),
                  params.assertCommitAllowed,
                ]),
              }
            : {}),
        }),
      );
    },
    async drain(): Promise<void> {
      closing = true;
      await AsyncWorkScope.runWhenAllIdle(
        () => [work],
        () => work.drain(),
      );
      prepared = new WeakMap();
    },
  };
}
