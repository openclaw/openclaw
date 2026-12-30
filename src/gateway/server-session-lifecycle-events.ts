import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getRuntimeConfig } from "../config/io.js";
import type { SessionLifecycleEvent } from "../sessions/session-lifecycle-events.js";
import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import type { GatewayBroadcastToConnIdsFn } from "./server-broadcast-types.js";
import type { SessionEventSubscriberRegistry } from "./server-chat-state.js";
import { resolveVisibleActiveSessionRunState } from "./server-methods/session-active-runs.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { hasSessionChangeReceivers } from "./session-change-receivers.js";
import { buildGatewaySessionSnapshot } from "./session-event-payload.js";
import { sessionEventInputs, withPreparedEventRow } from "./session-event-prepared-row.js";
import { prepareSessionEventProjection } from "./session-event-projection.js";
import {
  resolvePrivateSessionEventBroadcastScope,
  resolveSessionEventAgentScope,
} from "./session-request-agent.js";
import {
  isCurrentIncognitoEvent,
  type IncognitoEventOwner,
} from "./session-row-projection-access.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import { resolveSessionSubscriptionKeys } from "./session-subscription-keys.js";

type SessionEventSubscribers = Pick<SessionEventSubscriberRegistry, "getAll">;

export function createLifecycleEventBroadcastHandler(params: {
  broadcastToConnIds: GatewayBroadcastToConnIdsFn;
  sessionEventSubscribers: SessionEventSubscribers;
  getSessionRowProjection?: () => SessionRowProjection | undefined;
  resolveGatewayContext?: GatewayContextResolver;
}) {
  return async (
    emittedEvent: SessionLifecycleEvent,
    incognito?: IncognitoEventOwner,
  ): Promise<void> => {
    const connIds = params.sessionEventSubscribers.getAll();
    if (!hasSessionChangeReceivers(connIds)) {
      return;
    }
    const agentScope = resolveSessionEventAgentScope(
      getRuntimeConfig(),
      emittedEvent.sessionKey,
      normalizeOptionalString(emittedEvent.agentId),
      true,
    );
    if (!agentScope) {
      return;
    }
    const [eventAgentId, routingAgentId, compatibilityOwnerAgentId] = agentScope;
    const runStatusChange =
      emittedEvent.reason === "agent.input.settled" ||
      emittedEvent.reason === "background-processes" ||
      emittedEvent.reason === "run-capacity" ||
      emittedEvent.reason === "subagent-status";
    const broadcastOptions = {
      ...resolvePrivateSessionEventBroadcastScope(emittedEvent.sessionKey, agentScope),
      sessionEventSubscriptionKeys: routingAgentId
        ? resolveSessionSubscriptionKeys(
            emittedEvent.sessionKey,
            routingAgentId,
            compatibilityOwnerAgentId,
          )
        : [emittedEvent.sessionKey],
      dropIfSlow: !runStatusChange,
    };
    const broadcastInvalidation = (
      withoutRow: boolean,
      inputs = sessionEventInputs(emittedEvent),
    ) => {
      // A keyed fallback reaches plugins too. Lazy dispatch and failed row
      // preparation can both outlive the session that emitted it.
      if (
        incognito &&
        (routingAgentId !== incognito.query.agentId ||
          !isCurrentIncognitoEvent(incognito, params.getSessionRowProjection?.(), "unprepared"))
      ) {
        return;
      }
      params.broadcastToConnIds(
        "sessions.changed",
        {
          sessionKey: emittedEvent.sessionKey,
          ...(eventAgentId ? { agentId: eventAgentId } : {}),
          reason: emittedEvent.reason,
          ...inputs,
          ...(emittedEvent.catalogChanged ? { catalogChanged: true } : {}),
          ts: Date.now(),
        },
        params.sessionEventSubscribers.getAll(),
        withoutRow
          ? { ...broadcastOptions, dropIfSlow: false, prepareSessionProjection: () => undefined }
          : broadcastOptions,
      );
    };
    if (emittedEvent.reason === "agent.input.queued" && emittedEvent.inputIdsIncomplete) {
      return broadcastInvalidation(true);
    }
    if (
      emittedEvent.reason === "delete" ||
      emittedEvent.reason === "run-settled" ||
      !routingAgentId ||
      (!eventAgentId && !compatibilityOwnerAgentId)
    ) {
      broadcastInvalidation(emittedEvent.reason === "run-settled");
      return;
    }
    const projection = params.getSessionRowProjection?.();
    if (
      incognito &&
      (!incognito.record ||
        projection !== incognito.projection ||
        routingAgentId !== incognito.query.agentId)
    ) {
      return;
    }
    const query = incognito?.query ?? { key: emittedEvent.sessionKey, agentId: routingAgentId };
    const captured = incognito ? incognito.record : projection?.capture(query);
    if (!captured && emittedEvent.reason === "agent.input.queued") {
      return broadcastInvalidation(true, { inputIdsIncomplete: true });
    }
    const event: SessionLifecycleEvent =
      projection && !captured
        ? {
            sessionKey: emittedEvent.sessionKey,
            agentId: emittedEvent.agentId,
            reason: "updated",
            ...(emittedEvent.catalogChanged ? { catalogChanged: true } : {}),
          }
        : emittedEvent;
    const readActiveState = (session: { key: string; sessionId?: string }, storePath: string) =>
      resolveVisibleActiveSessionRunState({
        storePath,
        resolveGatewayContext: params.resolveGatewayContext,
        physicalPaths: projection?.physicalPaths,
        requestedKey: event.sessionKey,
        canonicalKey: session.key,
        sessionId: session.sessionId,
        agentId: routingAgentId,
        defaultAgentId: compatibilityOwnerAgentId,
        projectedAgentRunIndex:
          event.reason === "run-capacity"
            ? undefined
            : projection?.state.rowContext.projectedAgentRuns,
      });
    const capacityState =
      event.reason === "run-capacity" && projection
        ? readActiveState(
            {
              key: captured?.key ?? event.sessionKey,
              sessionId: captured?.entry?.sessionId,
            },
            captured?.storeTarget.storePath ??
              projection.state.scope({ agentId: routingAgentId }).path,
          )
        : undefined;
    const coalesceKey =
      !event.swarmGroupId && !event.catalogChanged && event.reason !== "run-capacity"
        ? `lifecycle:${event.reason}:${eventAgentId ?? ""}\0${routingAgentId}\0${event.sessionKey}`
        : undefined;
    const lifecycle = { captured, inputs: sessionEventInputs(event) };
    const inputsFor = (row: typeof captured) =>
      lifecycle.inputs?.inputIds && (!row || row.generation !== captured?.generation)
        ? { inputIdsIncomplete: true as const }
        : lifecycle.inputs;
    const fallback = runStatusChange || event.reason === "agent.input.queued";
    const invalidate = () => {
      if (lifecycle.inputs && projection && !incognito) {
        if (
          params.getSessionRowProjection?.() !== projection ||
          !captured ||
          !projection.isCurrent(captured)
        ) {
          return;
        }
      }
      const row = lifecycle.inputs?.inputIds && !incognito ? projection?.capture(query) : captured;
      broadcastInvalidation(true, inputsFor(row));
    };
    const publish = () =>
      withPreparedEventRow(
        projection,
        query,
        (read, ancestors, record) => {
          const current = captured ?? projection?.capture(query);
          if (
            params.getSessionRowProjection?.() !== projection ||
            (incognito
              ? !isCurrentIncognitoEvent(incognito, projection, read)
              : projection && (!current || !projection.isCurrent(current)))
          ) {
            return;
          }
          const sessionRow = record && read?.present(record);
          const activeRunState =
            capacityState ??
            (sessionRow && record
              ? readActiveState(sessionRow, record.storeTarget.storePath)
              : null);
          params.broadcastToConnIds(
            "sessions.changed",
            {
              sessionKey: event.sessionKey,
              ...(eventAgentId ? { agentId: eventAgentId } : {}),
              reason: event.reason,
              ...inputsFor(record),
              ...(event.catalogChanged ? { catalogChanged: true } : {}),
              parentSessionKey: event.parentSessionKey,
              label: event.label,
              displayName: event.displayName,
              ts: Date.now(),
              ...buildGatewaySessionSnapshot({
                sessionRow,
                agentId: eventAgentId,
                label: event.label,
                displayName: event.displayName,
                parentSessionKey: event.parentSessionKey,
                activeRunState,
              }),
              ...(event.swarmGroupId
                ? {
                    swarmGroupId: event.swarmGroupId,
                    kind: event.kind,
                    text: event.text,
                  }
                : {}),
            },
            connIds,
            {
              ...broadcastOptions,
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
        },
        coalesceKey,
        fallback ? invalidate : undefined,
        lifecycle,
      );
    try {
      await runOutsideAsyncWorkScope(publish);
    } catch (error) {
      if (fallback && !projection) {
        invalidate();
      }
      throw error;
    }
  };
}
