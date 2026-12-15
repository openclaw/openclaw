import { isDefinitiveRunLifecycle } from "../agents/agent-run-terminal-outcome.js";
import { getRuntimeConfig } from "../config/io.js";
import { isSameSessionOccurrence } from "../config/sessions/session-archive-undo.js";
import { composeSessionSourceAssertion } from "../config/sessions/session-source-authority.js";
import { matchesPersistedClientRunId } from "../config/sessions/terminal-status.js";
import type { AgentEventRuntimePayload } from "../infra/agent-events.js";
import { createAgentRunStaleLifecycleError } from "../infra/agent-lifecycle-error.js";
import { getAgentRunContextOwnerStatus } from "../infra/agent-run-registry.js";
import type { CapturedAgentRunTerminalWriteContext } from "../infra/agent-run-terminal-writes.js";
import { measureDiagnosticsTimelineSpan } from "../infra/diagnostics-timeline.js";
import { runWithRetainedGatewayRootWork } from "../process/gateway-work-admission.js";
import {
  readSessionTranscriptRunId,
  type InternalSessionTranscriptUpdate,
} from "../sessions/transcript-events.js";
import { AsyncWorkScope, runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import {
  prepareGatewaySessionLifecycleEvent,
  type persistGatewaySessionLifecycleEvent,
} from "./session-lifecycle-state.js";
import type { SessionRowProjection } from "./session-row-projection.js";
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
  const pendingBySession = new Map<string, Promise<void>>();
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
    const persist = prepareGatewaySessionLifecycleEvent(params);
    const key = JSON.stringify([target.agentId, target.canonicalKey]);
    const previous = pendingBySession.get(key);
    const promise = previous
      ? measureDiagnosticsTimelineSpan("gateway.session_lifecycle.fifo", () => previous, {
          config: cfg,
          attributes: { runId: params.event.runId ?? null },
          omitErrorMessage: true,
        }).then(persist, persist)
      : persist();
    pendingBySession.set(key, promise);
    const release = () => {
      if (pendingBySession.get(key) === promise) {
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
    const authority = params.authority;
    const persist = () =>
      enqueue({
        sessionKey: params.sessionKey,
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
    observeTranscript(update: InternalSessionTranscriptUpdate, projection?: SessionRowProjection) {
      const target = update.target;
      const runId = readSessionTranscriptRunId(update.message);
      if (!target?.storePath || !runId || !projection) {
        return undefined;
      }
      const { agentId, sessionKey, storePath } = target;
      const query = { key: sessionKey, agentId, storePath };
      const lookup = () => {
        const entry = projection.capture(query)?.entry;
        const route = entry?.$backgroundTurn;
        return entry &&
          (typeof route?.delivery === "object" || route?.delivery === "waiting") &&
          matchesPersistedClientRunId(route.executionRunId ?? route.runId, runId) &&
          isSameSessionOccurrence(
            { sessionId: entry.sessionId },
            { sessionId: target.sessionId },
          ) &&
          isSameSessionOccurrence({ sessionId: route.sourceId }, { sessionId: target.sessionId })
          ? route
          : undefined;
      };
      const route = lookup();
      if (!route) {
        const source = projection.capture(query);
        if (
          !source?.entry?.$backgroundTurn ||
          !isSameSessionOccurrence(
            { sessionId: source.entry.sessionId },
            { sessionId: target.sessionId },
          )
        ) {
          return undefined;
        }
        const prior = projection.selectEntries({ parentSessionKey: source }).find((row) => {
          const receipt = row.entry.$workflowResultUnavailable;
          return (
            row.agentId === agentId &&
            row.storeTarget.storePath === source.storeTarget.storePath &&
            row.entry.forkSource?.sessionKey === sessionKey &&
            isSameSessionOccurrence(row.entry.forkSource, { sessionId: target.sessionId }) &&
            typeof receipt === "object" &&
            matchesPersistedClientRunId(receipt.executionRunId ?? receipt.runId, runId)
          );
        });
        const receipt = prior?.entry.$workflowResultUnavailable;
        if (!prior || typeof receipt !== "object") {
          return undefined;
        }
        return track(async () => {
          const { saveWorkflowResult } = await import("./session-background-turn.js");
          const { patchSessionEntryCore } = await import("../config/sessions/session-accessor.js");
          const scope = { sessionKey: prior.key, agentId, storePath };
          const saved = await saveWorkflowResult(
            {
              ...receipt,
              key: prior.key,
              sourceId: target.sessionId,
              sessionId: prior.entry.sessionId,
              lifecycleRevision: prior.entry.lifecycleRevision,
            },
            agentId,
            storePath,
            undefined,
            sessionKey,
            () => {
              if (!projection.isCurrent(source)) {
                throw createAgentRunStaleLifecycleError();
              }
            },
          );
          if (saved.ok) {
            await patchSessionEntryCore(
              scope,
              (entry) =>
                isSameSessionOccurrence(entry, prior.entry)
                  ? { $workflowResultUnavailable: undefined }
                  : null,
              { preserveActivity: true, requireWriteSuccess: true },
            );
          }
        });
      }
      const settling = pendingBySession.get(JSON.stringify([agentId, sessionKey]));
      return track(async () => {
        await settling;
        const { deliverWorkflowResult } = await import("./session-background-turn.js");
        const assertCurrent = () => {
          const current = lookup();
          if (!current || current.key !== route.key || !isSameSessionOccurrence(current, route)) {
            throw createAgentRunStaleLifecycleError();
          }
        };
        const waiting = lookup();
        if (!waiting || waiting.delivery !== "waiting") {
          return;
        }
        await deliverWorkflowResult(
          waiting,
          agentId,
          storePath,
          undefined,
          sessionKey,
          assertCurrent,
        );
      });
    },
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
