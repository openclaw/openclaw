import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { runWithoutSessionActorStorage } from "../config/sessions/session-actor-storage-binding.js";
import type { AgentEventPayload, AgentEventRuntimePayload } from "../infra/agent-events.js";
import { projectedAgentRunInputKey } from "../infra/agent-run-projection.js";
import type { AgentRunContext } from "../infra/agent-run-registry.types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { logError } from "../logger.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { wakeSessionControllerMailboxes } from "../sessions/session-controller.mailbox.js";
import { parseCronRunScopeSuffix } from "../sessions/session-key-utils.js";
import { emitSessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import type { GatewayBroadcastToConnIdsFn } from "./server-broadcast-types.js";
import type { SessionEventSubscriberRegistry } from "./server-chat-state.js";
import { hasSessionChangeReceivers } from "./session-change-receivers.js";
import { buildGatewaySessionSnapshot } from "./session-event-payload.js";
import { withPreparedSessionEventRow } from "./session-event-prepared-row.js";
import { prepareSessionEventProjection } from "./session-event-projection.js";
import type { persistGatewaySessionLifecycleEvent } from "./session-lifecycle-state.js";
import { resolveSessionEventAgentScope } from "./session-request-agent.js";
import type { SessionRowReadView } from "./session-row-prepared-read.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { resolveIncognitoSessionStoreKey } from "./session-store-key.js";
import { resolveSessionSubscriptionKey } from "./session-subscription-keys.js";
import type { GatewaySessionRow } from "./session-utils.js";
import { formatForLog } from "./ws-log.js";

export type SessionEventSnapshotDependencies = {
  loadGatewaySessionLifecycleSnapshotForEvent: (
    key: string,
    options?: {
      agentId?: string;
      ownerEvent?: AgentEventPayload;
      sessionRows?: SessionRowReadView;
    },
  ) => {
    row: GatewaySessionRow | null;
    lifecycleRunId?: string;
    storePath?: string;
    withholdEventFailure?: boolean;
  };
  resolveSessionActiveRunState?: (params: {
    requestedKey: string;
    canonicalKey: string;
    storePath?: string;
    sessionId?: string;
    agentId?: string;
  }) => { active: boolean; runIds?: string[] };
};

function createSessionEventSnapshotBuilder({
  loadGatewaySessionLifecycleSnapshotForEvent,
  resolveSessionActiveRunState,
}: SessionEventSnapshotDependencies) {
  return (
    sessionKey: string,
    evt?: AgentEventPayload,
    agentId?: string,
    includeActiveRunState = false,
    lifecycleProjection = false,
    ownerEvent = evt,
    read?: SessionRowReadView,
  ) => {
    const snapshotOptions =
      agentId || ownerEvent || read
        ? {
            ...(agentId ? { agentId } : {}),
            ...(ownerEvent ? { ownerEvent } : {}),
            ...(read ? { sessionRows: read } : {}),
          }
        : undefined;
    const lifecycleSnapshot = loadGatewaySessionLifecycleSnapshotForEvent(
      sessionKey,
      snapshotOptions,
    );
    const { lifecycleRunId, row } = lifecycleSnapshot;
    const activeRunState = includeActiveRunState
      ? resolveSessionActiveRunState?.({
          requestedKey: sessionKey,
          canonicalKey: row?.key ?? sessionKey,
          ...(lifecycleSnapshot.storePath ? { storePath: lifecycleSnapshot.storePath } : {}),
          ...(row?.sessionId ? { sessionId: row.sessionId } : {}),
          ...(agentId ? { agentId } : {}),
        })
      : undefined;
    return buildGatewaySessionSnapshot({
      sessionRow: row,
      agentId,
      lifecycle: lifecycleProjection,
      event: evt,
      withholdEventFailure: lifecycleSnapshot.withholdEventFailure,
      lifecycleRunId,
      activeRunState,
    });
  };
}

type SessionLifecycleEvent = {
  event: AgentEventRuntimePayload;
  sessionKey: string;
  agentId: string | undefined;
  clientRunId: string;
};

type SessionLifecyclePublication = SessionLifecycleEvent &
  (
    | { phase: "start" | "model"; runContext: AgentRunContext | undefined }
    | {
        phase: "end" | "error";
        persistence: Promise<void>;
        projection: SessionRowProjection | undefined;
        shouldPublish?: () => boolean;
      }
  );

export function createSessionLifecyclePublisher(
  deps: SessionEventSnapshotDependencies & {
    broadcastToConnIds: GatewayBroadcastToConnIdsFn;
    sessionEventSubscribers: SessionEventSubscriberRegistry;
    getSessionRowProjection?: () => SessionRowProjection | undefined;
    persistGatewaySessionLifecycleEventForEvent: typeof persistGatewaySessionLifecycleEvent;
  },
) {
  const buildSnapshot = createSessionEventSnapshotBuilder(deps);
  const publishedModelInputs = new WeakMap<AgentRunContext, string>();
  const persist = ({ event, sessionKey, agentId, clientRunId }: SessionLifecycleEvent) =>
    deps.persistGatewaySessionLifecycleEventForEvent({
      sessionKey,
      agentId,
      event,
      ...(clientRunId !== event.runId ? { clientRunId } : {}),
    });
  const prepareSnapshot = (...args: Parameters<typeof withPreparedSessionEventRow>) =>
    runWithoutSessionActorStorage(() => withPreparedSessionEventRow(...args));
  const publish = (params: SessionLifecyclePublication) => {
    const { event, phase, sessionKey, agentId, clientRunId } = params;
    const broadcastSnapshot = (
      snapshotEvent: AgentEventPayload | undefined,
      sessionEventConnIds: ReadonlySet<string>,
      projection: SessionRowProjection | undefined,
      read?: SessionRowReadView,
      ancestors?: ReturnType<SessionRowProjection["ancestorRows"]>,
    ) => {
      const snapshot = buildSnapshot(
        sessionKey,
        snapshotEvent,
        agentId,
        true,
        phase !== "model",
        event,
        read,
      );
      if (!snapshot.session) {
        // Durable sessions can publish without a prepared runtime. Private keys
        // still need a row, including aliases resolved by the active config.
        const cfg = getRuntimeConfigSnapshot();
        const owner = cfg && resolveSessionEventAgentScope(cfg, sessionKey, agentId)?.[1];
        if (
          isIncognitoSessionKey(sessionKey) ||
          (cfg && owner && resolveIncognitoSessionStoreKey(cfg, owner, sessionKey))
        ) {
          return false;
        }
      }
      deps.broadcastToConnIds(
        "sessions.changed",
        {
          sessionKey,
          ...(agentId ? { agentId } : {}),
          phase,
          runId: event.runId,
          ...(clientRunId !== event.runId ? { clientRunId } : {}),
          ts: event.ts,
          ...snapshot,
        },
        sessionEventConnIds,
        {
          dropIfSlow: phase !== "end" && phase !== "error",
          sessionEventSubscriptionKeys: [
            agentId ? resolveSessionSubscriptionKey(sessionKey, agentId) : sessionKey,
          ],
          ...(read && projection
            ? {
                prepareSessionProjection: prepareSessionEventProjection(projection, read, {
                  ancestors,
                  reuseEnvelope: true,
                }),
              }
            : {}),
        },
      );
      return true;
    };
    switch (params.phase) {
      case "end":
      case "error": {
        const { persistence, projection } = params;
        const broadcastSessionChange = (snapshotEvent?: AgentEventPayload) => {
          if (
            params.shouldPublish?.() === false ||
            parseCronRunScopeSuffix(sessionKey).runId ||
            !hasSessionChangeReceivers(deps.sessionEventSubscribers.getAll())
          ) {
            return undefined;
          }
          return prepareSnapshot(projection, sessionKey, agentId, (read, ancestors) => {
            const sessionEventConnIds = deps.sessionEventSubscribers.getAll();
            if (hasSessionChangeReceivers(sessionEventConnIds)) {
              broadcastSnapshot(snapshotEvent, sessionEventConnIds, projection, read, ancestors);
            }
          });
        };
        void persistence
          .then(
            async () => {
              wakeSessionControllerMailboxes(sessionKey);
              await broadcastSessionChange();
            },
            async (err: unknown) => {
              logError(
                `gateway: terminal session persistence failed session=${formatForLog(sessionKey)} run=${formatForLog(event.runId)} error=${formatForLog(err)}`,
              );
              await broadcastSessionChange(event);
            },
          )
          .catch((error: unknown) => {
            // Check the event's original owner before a fallback captures
            // whoever now occupies this key.
            if (params.shouldPublish?.() !== false) {
              emitSessionLifecycleEvent({ sessionKey, agentId, reason: "run-settled" });
            }
            logError(
              `gateway: terminal session snapshot publication failed: ${formatErrorMessage(error)}`,
            );
          });
        return;
      }
      case "start":
      case "model": {
        const { runContext } = params;
        if (phase === "start") {
          void persist(params).catch((err: unknown) => {
            logError(
              `gateway: start session persistence failed session=${formatForLog(sessionKey)} run=${formatForLog(event.runId)} error=${formatForLog(err)}`,
            );
          });
        }
        const sessionEventConnIds = deps.sessionEventSubscribers.getAll();
        if (!hasSessionChangeReceivers(sessionEventConnIds)) {
          return;
        }
        const readModelInput = () =>
          phase === "model" && runContext
            ? JSON.stringify([sessionKey, agentId, projectedAgentRunInputKey(runContext)])
            : undefined;
        const observedModelInput = readModelInput();
        if (
          runContext &&
          observedModelInput &&
          publishedModelInputs.get(runContext) === observedModelInput
        ) {
          return;
        }
        const projection = deps.getSessionRowProjection?.();
        const publishPrepared: Parameters<typeof withPreparedSessionEventRow>[3] = (
          read,
          ancestors,
        ) => {
          const modelInput = readModelInput();
          if (runContext && modelInput && publishedModelInputs.get(runContext) === modelInput) {
            return;
          }
          const published = broadcastSnapshot(
            event,
            sessionEventConnIds,
            projection,
            read,
            ancestors,
          );
          if (published && runContext && modelInput) {
            publishedModelInputs.set(runContext, modelInput);
          }
        };
        void prepareSnapshot(
          projection,
          sessionKey,
          agentId,
          publishPrepared,
          `chat-lifecycle:${phase}:${event.runId}:${clientRunId}:${agentId ?? ""}\0${sessionKey}`,
        ).catch((error: unknown) =>
          logError(`gateway: session snapshot publication failed: ${formatErrorMessage(error)}`),
        );
      }
    }
  };
  return { buildSnapshot, persist, publish };
}
