import path from "node:path";
import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import {
  readTranscriptDisplayPosition,
  type TranscriptDisplayPosition,
} from "../chat/transcript-display-position.js";
import { getRuntimeConfig } from "../config/io.js";
import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { isSessionTranscriptProjectionUnavailableError } from "../config/sessions/session-transcript-projection-error.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { normalizeAgentId, parseAgentSessionKey } from "../routing/session-key.js";
import { NESTED_TOOL_ACTIVITY_CUSTOM_TYPE } from "../sessions/nested-tool-activity.js";
import { parseCronRunScopeSuffix } from "../sessions/session-key-utils.js";
import type { InternalSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { createDeferredCore } from "../shared/deferred.js";
import { requiresChannelMentionDisplayRead } from "./chat-display-projection.channel-mentions.js";
import { isPendingAssistantError } from "./chat-display-projection.core.js";
import { prepareForwardedMessageCronJobNameResolver } from "./chat-display-projection.cron.js";
import { readPluginSteeringId } from "./chat-display-projection.history.js";
import { projectChatDisplayMessage } from "./chat-display-projection.js";
import type { GatewayBroadcastToConnIdsFn } from "./server-broadcast-types.js";
import type {
  SessionEventSubscriberRegistry,
  SessionMessageSubscriberRegistry,
} from "./server-chat-state.js";
import type { GatewayClient } from "./server-methods/client-types.js";
import { resolveVisibleActiveSessionRunState } from "./server-methods/session-active-runs.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { hasSessionChangeReceivers } from "./session-change-receivers.js";
import { buildGatewaySessionSnapshot } from "./session-event-payload.js";
import {
  readTranscriptUpdateLifecycleOwner,
  sessionEventPublicationRows,
  withPreparedEventRow,
} from "./session-event-prepared-row.js";
import {
  prepareSessionEventProjection,
  sessionMessageActivity,
} from "./session-event-projection.js";
import {
  resolvePrivateSessionEventBroadcastScope,
  resolveSessionEventAgentScope,
  type SessionEventAgentScope,
} from "./session-request-agent.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import {
  resolveSessionSubscriptionKey,
  resolveSessionSubscriptionKeys,
} from "./session-subscription-keys.js";
import { projectCommittedTranscriptMessage } from "./session-transcript-entry-message.js";
import { projectSessionMessagePayload } from "./session-transcript-message.js";
import {
  readSessionMessageByIdAsync,
  readSessionMessageCountAsync,
} from "./session-transcript-readers.js";

type SessionEventSubscribers = Pick<SessionEventSubscriberRegistry, "getAll">;
type SessionMessageSubscribers = Pick<SessionMessageSubscriberRegistry, "get">;

type TranscriptPublication = {
  identity?: string;
  projection: SessionRowProjection | undefined;
  update: InternalSessionTranscriptUpdate;
  markerCaptured: ReturnType<SessionRowProjection["capture"]>;
  coalesced?: { activity: ReturnType<typeof sessionMessageActivity> };
};

function updateActivity(update: InternalSessionTranscriptUpdate) {
  return sessionMessageActivity(update.message, update.runId);
}

function isCurrentPublication(
  { update, projection, markerCaptured }: TranscriptPublication,
  currentProjection: SessionRowProjection | undefined,
): boolean {
  if (
    currentProjection !== projection ||
    (markerCaptured && !projection?.isCurrent(markerCaptured))
  ) {
    return false;
  }
  const lifecycleRevision = normalizeOptionalString(update.lifecycleRevision);
  if (!lifecycleRevision) {
    return true;
  }
  const current = readTranscriptUpdateLifecycleOwner(update, projection);
  return Boolean(
    current && (!current.lifecycleRevision || current.lifecycleRevision === lifecycleRevision),
  );
}

function rejectedPublicationActivity(
  publication: TranscriptPublication,
  getProjection?: () => SessionRowProjection | undefined,
) {
  try {
    const activity = publication.coalesced?.activity ?? updateActivity(publication.update);
    return activity && isCurrentPublication(publication, getProjection?.()) ? activity : undefined;
  } catch {
    return undefined;
  }
}

function hasCompleteTranscriptTarget(update: InternalSessionTranscriptUpdate): boolean {
  return Boolean(
    normalizeOptionalString(update.target?.agentId) &&
    normalizeOptionalString(update.target?.sessionId) &&
    normalizeOptionalString(update.target?.sessionKey) &&
    normalizeOptionalString(update.target?.storePath),
  );
}

export function createTranscriptUpdateBroadcastHandler(params: {
  broadcastToConnIds: GatewayBroadcastToConnIdsFn;
  sessionEventSubscribers: SessionEventSubscribers;
  sessionMessageSubscribers: SessionMessageSubscribers;
  getSessionRowProjection?: () => SessionRowProjection | undefined;
  resolveGatewayContext?: GatewayContextResolver;
}) {
  const broadcastQueues = new Map<
    string,
    {
      key: string | undefined;
      agentId: string | undefined;
      sessionId: string | undefined;
      storePath: string | undefined;
      keyReady: Promise<string | undefined>;
      settled: Promise<void>;
      task: Promise<false | void>;
      pending?: TranscriptPublication;
    }
  >();
  const unresolvedQueueKeys = new Set<string>();
  return (update: InternalSessionTranscriptUpdate): Promise<false | void> => {
    const projection = params.getSessionRowProjection?.();
    const suppliedRevision = normalizeOptionalString(update.lifecycleRevision);
    const lifecycleOwner =
      !suppliedRevision && update.message !== undefined
        ? readTranscriptUpdateLifecycleOwner(update, projection)
        : undefined;
    const lifecycleRevision =
      suppliedRevision ??
      (update.message !== undefined ? lifecycleOwner?.lifecycleRevision : undefined);
    const legacyMarker = parseSqliteSessionFileMarker(update.sessionFile);
    const markerCaptured =
      legacyMarker && !hasCompleteTranscriptTarget(update)
        ? projection?.findBySessionId(legacyMarker)[0]
        : undefined;
    const sessionKey =
      normalizeOptionalString(update.target?.sessionKey) ??
      normalizeOptionalString(update.sessionKey) ??
      markerCaptured?.key;
    const agentId =
      normalizeOptionalString(update.target?.agentId) ??
      normalizeOptionalString(update.agentId) ??
      legacyMarker?.agentId;
    const agentScope = sessionKey
      ? resolveSessionEventAgentScope(getRuntimeConfig(), sessionKey, agentId)
      : undefined;
    if (agentScope === null) {
      return Promise.resolve();
    }
    const queuedUpdate =
      projection &&
      legacyMarker &&
      !hasCompleteTranscriptTarget(update) &&
      !markerCaptured &&
      !lifecycleRevision
        ? { ...update, message: undefined }
        : lifecycleRevision
          ? { ...update, lifecycleRevision }
          : update;
    const laneKey =
      sessionKey && agentScope?.[1]
        ? resolveSessionSubscriptionKey(sessionKey, agentScope[1])
        : (sessionKey ?? normalizeOptionalString(update.sessionFile) ?? "");
    const queueKey = `${sessionKey ? "key" : "file"}:${laneKey}`;
    const tail = broadcastQueues.get(queueKey);
    const target = queuedUpdate.target;
    const identity =
      target?.storePath &&
      hasCompleteTranscriptTarget(queuedUpdate) &&
      lifecycleRevision &&
      !isPendingAssistantError(queuedUpdate.message)
        ? JSON.stringify([
            target.agentId,
            target.sessionId,
            path.resolve(target.storePath),
            lifecycleRevision,
          ])
        : undefined;
    if (
      identity &&
      tail?.pending?.identity === identity &&
      tail.pending.projection === projection
    ) {
      const pending = tail.pending;
      if (!pending.coalesced) {
        const first = pending.update;
        pending.coalesced = { activity: updateActivity(first) };
        pending.update = {
          target: first.target,
          sessionKey: first.sessionKey,
          agentId: first.agentId,
          lifecycleRevision: first.lifecycleRevision,
        };
      }
      pending.coalesced.activity ??= updateActivity(queuedUpdate);
      return tail.task;
    }
    const pending: TranscriptPublication = {
      identity,
      projection,
      markerCaptured,
      update: queuedUpdate,
    };
    const queueAgentId =
      agentScope?.[1] ??
      (legacyMarker
        ? normalizeAgentId(legacyMarker.agentId)
        : agentId
          ? normalizeAgentId(agentId)
          : undefined);
    const earlierLaneTails = sessionKey
      ? [
          ...(tail ? [tail] : []),
          ...[...unresolvedQueueKeys].flatMap((key) => broadcastQueues.get(key) ?? []),
        ]
      : broadcastQueues.values();
    const predecessors = [...new Set(earlierLaneTails)].filter((queue) => {
      if (queue === tail) {
        return true;
      }
      if (queue.key !== undefined) {
        return !sessionKey || queue.key === laneKey;
      }
      const current =
        sessionKey &&
        projection &&
        queue.agentId &&
        queue.storePath &&
        !projection.needsMembershipPreparation() &&
        (parseAgentSessionKey(laneKey) || laneKey === "global" || laneKey === "unknown")
          ? projection.sharingTarget({
              agentId: queue.agentId,
              key: sessionKey,
              storePath: queue.storePath,
            })
          : undefined;
      return (
        (!queue.agentId || !queueAgentId || queue.agentId === queueAgentId) &&
        (!current || !queue.sessionId || queue.sessionId === current.entry.sessionId)
      );
    });
    const keyReady = createDeferredCore<string | undefined>();
    let resolvedKey = sessionKey ? laneKey : undefined;
    if (resolvedKey !== undefined) {
      keyReady.resolve(resolvedKey);
    }
    const joinQueue = async (key: string): Promise<void> => {
      resolvedKey = key;
      keyReady.resolve(key);
      const canonicalQueueKey = `key:${key}`;
      const canonicalTail = broadcastQueues.get(canonicalQueueKey);
      if (!canonicalTail || predecessors.includes(canonicalTail)) {
        broadcastQueues.set(canonicalQueueKey, reservation);
      }
      if (broadcastQueues.get(queueKey) === reservation) {
        unresolvedQueueKeys.delete(queueKey);
      }
      await Promise.all(
        predecessors.splice(0).map(async (queue) => {
          if (queue === tail || (queue.key ?? (await queue.keyReady)) === key) {
            await queue.settled;
          }
        }),
      );
    };
    const task = (tail?.settled ?? Promise.resolve()).then(async () => {
      reservation.pending = undefined;
      try {
        if (sessionKey) {
          await joinQueue(laneKey);
        }
        const published = await handleTranscriptUpdateBroadcast(
          params,
          pending,
          agentScope,
          sessionKey ? undefined : joinQueue,
        );
        return pending.coalesced ? false : published;
      } catch (error) {
        if (sessionKey && agentScope && !isPendingAssistantError(pending.update.message)) {
          try {
            const { connIds, broadcastKeys } = resolveSessionEventAudience(
              params,
              sessionKey,
              agentScope,
            );
            params.broadcastToConnIds(
              "sessions.changed",
              {
                sessionKey,
                ...(agentScope[0] ? { agentId: agentScope[0] } : {}),
                phase: "message",
                ts: Date.now(),
                ...rejectedPublicationActivity(pending, params.getSessionRowProjection),
              },
              connIds,
              {
                ...resolvePrivateSessionEventBroadcastScope(sessionKey, agentScope),
                sessionEventSubscriptionKeys: broadcastKeys,
              },
            );
          } catch (invalidationError) {
            throw new AggregateError(
              [error, invalidationError],
              "Transcript history invalidation failed after a rejected publication",
              { cause: invalidationError },
            );
          }
        }
        throw error;
      } finally {
        keyReady.resolve(undefined);
      }
    });
    const settled = task.then(
      () => undefined,
      () => undefined,
    );
    const reservation: NonNullable<ReturnType<typeof broadcastQueues.get>> = {
      get key() {
        return resolvedKey;
      },
      agentId: queueAgentId,
      sessionId: legacyMarker?.sessionId,
      storePath: legacyMarker?.storePath,
      keyReady: keyReady.promise,
      settled,
      task,
      pending,
    };
    broadcastQueues.set(queueKey, reservation);
    if (!sessionKey) {
      unresolvedQueueKeys.add(queueKey);
    }
    void settled.then(() => {
      for (const key of new Set([queueKey, `key:${resolvedKey}`])) {
        if (broadcastQueues.get(key) === reservation) {
          broadcastQueues.delete(key);
          unresolvedQueueKeys.delete(key);
        }
      }
    });
    return task;
  };
}

function resolveSessionEventAudience(
  params: {
    sessionEventSubscribers: SessionEventSubscribers;
    sessionMessageSubscribers: SessionMessageSubscribers;
  },
  sessionKey: string,
  [, routingAgentId, compatibilityOwnerAgentId]: SessionEventAgentScope,
) {
  const connIds = new Set(params.sessionEventSubscribers.getAll());
  const broadcastKeys = routingAgentId
    ? resolveSessionSubscriptionKeys(sessionKey, routingAgentId, compatibilityOwnerAgentId)
    : [sessionKey];
  for (const broadcastKey of broadcastKeys) {
    for (const connId of params.sessionMessageSubscribers.get(broadcastKey)) {
      connIds.add(connId);
    }
  }
  return { connIds, broadcastKeys };
}

async function handleTranscriptUpdateBroadcast(
  params: {
    broadcastToConnIds: GatewayBroadcastToConnIdsFn;
    sessionEventSubscribers: SessionEventSubscribers;
    sessionMessageSubscribers: SessionMessageSubscribers;
    getSessionRowProjection?: () => SessionRowProjection | undefined;
    resolveGatewayContext?: GatewayContextResolver;
  },
  publication: TranscriptPublication,
  capturedAgentScope: SessionEventAgentScope | undefined,
  joinQueue?: (key: string) => Promise<void>,
): Promise<false | void> {
  const { update, projection, markerCaptured, coalesced } = publication;
  const legacyMarker = parseSqliteSessionFileMarker(update.sessionFile);
  const targetAgentId = normalizeOptionalString(update.target?.agentId);
  const targetSessionId = normalizeOptionalString(update.target?.sessionId);
  const targetSessionKey = normalizeOptionalString(update.target?.sessionKey);
  const suppliedSessionKey = normalizeOptionalString(update.sessionKey);
  const candidateSessionKey = targetSessionKey ?? suppliedSessionKey;
  const targetKeyAgentId = parseAgentSessionKey(candidateSessionKey)?.agentId;
  const targetStorePath = normalizeOptionalString(update.target?.storePath);
  const completeTarget = hasCompleteTranscriptTarget(update);
  if (legacyMarker && !completeTarget && projection) {
    await projection.prepareMembership();
    if (params.getSessionRowProjection?.() !== projection) {
      return;
    }
  }
  const markerMatches =
    legacyMarker && !completeTarget ? (projection?.findBySessionId(legacyMarker) ?? []) : [];
  const candidateKeyEntry =
    candidateSessionKey && legacyMarker && !completeTarget
      ? projection?.capture({
          agentId: legacyMarker.agentId,
          key: candidateSessionKey,
          storePath: legacyMarker.storePath,
        })?.entry
      : undefined;
  if (targetKeyAgentId && targetAgentId && targetKeyAgentId !== targetAgentId) {
    return;
  }
  if (
    legacyMarker &&
    !completeTarget &&
    ((targetAgentId && targetAgentId !== legacyMarker.agentId) ||
      (targetSessionId &&
        targetSessionId !== legacyMarker.sessionId &&
        candidateKeyEntry?.sessionId !== legacyMarker.sessionId) ||
      (targetKeyAgentId && targetKeyAgentId !== legacyMarker.agentId) ||
      (candidateSessionKey &&
        ((candidateKeyEntry && candidateKeyEntry.sessionId !== legacyMarker.sessionId) ||
          (!candidateKeyEntry && markerMatches.length > 0))) ||
      (targetStorePath && path.resolve(targetStorePath) !== path.resolve(legacyMarker.storePath)))
  ) {
    return;
  }
  const compatibleLegacyMarker = completeTarget ? undefined : legacyMarker;
  const sessionKey = compatibleLegacyMarker
    ? candidateKeyEntry?.sessionId === compatibleLegacyMarker.sessionId ||
      (!candidateKeyEntry && markerMatches.length === 0)
      ? candidateSessionKey
      : markerMatches[0]?.key
    : candidateSessionKey;
  if (!sessionKey) {
    return;
  }
  const publicationStorePath = targetStorePath ?? compatibleLegacyMarker?.storePath;
  const markerIsCurrent = () => !markerCaptured || projection?.isCurrent(markerCaptured);
  if (!markerIsCurrent()) {
    return;
  }
  const agentScope =
    capturedAgentScope ??
    resolveSessionEventAgentScope(
      getRuntimeConfig(),
      sessionKey,
      compatibleLegacyMarker?.agentId ?? targetAgentId ?? update.agentId,
    );
  if (!agentScope) {
    return;
  }
  if (joinQueue) {
    await joinQueue(
      agentScope[1] ? resolveSessionSubscriptionKey(sessionKey, agentScope[1]) : sessionKey,
    );
    if (params.getSessionRowProjection?.() !== projection || !markerIsCurrent()) {
      return;
    }
  }
  const [eventAgentId, routingAgentId, compatibilityOwnerAgentId] = agentScope;
  const { connIds, broadcastKeys } = resolveSessionEventAudience(params, sessionKey, agentScope);
  if (connIds.size === 0) {
    if (
      !hasSessionChangeReceivers(connIds) ||
      (update.message !== undefined &&
        projectChatDisplayMessage(update.message, { resolveCronJobName: () => undefined }))
    ) {
      return;
    }
  }
  if (!eventAgentId && !compatibilityOwnerAgentId && !parseAgentSessionKey(sessionKey)) {
    if (!isCurrentPublication(publication, params.getSessionRowProjection?.())) {
      return;
    }
    params.broadcastToConnIds(
      "sessions.changed",
      { sessionKey, phase: "message", ts: Date.now() },
      connIds,
      {
        ...resolvePrivateSessionEventBroadcastScope(sessionKey, agentScope),
        sessionEventSubscriptionKeys: broadcastKeys,
        dropIfSlow: true,
      },
    );
    return;
  }
  let message = update.message;
  let publicationFailed = false;
  let messageSeq = asPositiveSafeInteger(update.messageSeq);
  let transcriptPosition: TranscriptDisplayPosition | undefined;
  if (message !== undefined && update.anchor?.displaySeq !== undefined) {
    const committed = projectCommittedTranscriptMessage(message, update.anchor);
    message = committed.message;
    messageSeq = committed.seq;
    transcriptPosition = committed.transcriptPosition;
  } else if (message !== undefined && update.messageId && completeTarget && targetSessionId) {
    // SDK compatibility path: plugins that don't pass the append's anchor yet keep their stored position.
    try {
      const stored = await readSessionMessageByIdAsync(
        {
          agentId: targetAgentId,
          sessionId: targetSessionId,
          sessionKey,
          storePath: targetStorePath,
        },
        update.messageId,
      );
      message = stored.message;
      messageSeq = stored.seq;
      transcriptPosition = readTranscriptDisplayPosition(
        asOptionalRecord(asOptionalRecord(message)?.["__openclaw"])?.transcriptPosition,
      );
    } catch (error) {
      if (
        !isSessionTranscriptProjectionUnavailableError(error) &&
        !(error instanceof WorkerTaskError && error.code === "overloaded")
      ) {
        throw error;
      }
      message = undefined;
      publicationFailed = true;
    }
  } else if (message !== undefined && messageSeq === undefined) {
    const query = routingAgentId
      ? { agentId: routingAgentId, key: sessionKey, storePath: publicationStorePath }
      : undefined;
    const fallbackTarget =
      projection && query
        ? await sessionEventPublicationRows(projection).withReadyRows(
            () => [query],
            (read) => read.selectEntries(query)[0],
            { metadataOnly: true },
          )
        : undefined;
    const entry = fallbackTarget?.entry;
    const messageSessionId =
      compatibleLegacyMarker?.sessionId ??
      normalizeOptionalString(update.target?.sessionId) ??
      entry?.sessionId;
    const storePath = publicationStorePath ?? fallbackTarget?.storeTarget.storePath;
    try {
      messageSeq = messageSessionId
        ? asPositiveSafeInteger(
            await readSessionMessageCountAsync({
              agentId: update.target?.agentId ?? routingAgentId,
              sessionEntry: entry,
              sessionId: messageSessionId,
              sessionKey,
              storePath,
            }),
          )
        : undefined;
    } catch (error) {
      if (!(error instanceof WorkerTaskError && error.code === "overloaded")) {
        throw error;
      }
      message = undefined;
      publicationFailed = true;
    }
  }
  const resolveCronJobName = await prepareForwardedMessageCronJobNameResolver(
    message === undefined ? [] : [message],
  );
  await withPreparedEventRow(
    projection,
    routingAgentId
      ? { key: sessionKey, agentId: routingAgentId, storePath: publicationStorePath }
      : undefined,
    (read, ancestors, record) => {
      if (!isCurrentPublication(publication, params.getSessionRowProjection?.())) {
        return;
      }
      const sessionRow = record && read?.present(record);
      const activeRunState =
        record &&
        sessionRow &&
        (sessionRow.key !== "global" || routingAgentId !== undefined || compatibilityOwnerAgentId)
          ? resolveVisibleActiveSessionRunState({
              storePath: record.storeTarget.storePath,
              resolveGatewayContext: params.resolveGatewayContext,
              requestedKey: sessionKey,
              canonicalKey: sessionRow.key,
              sessionId: sessionRow.sessionId,
              ...(routingAgentId ? { agentId: routingAgentId } : {}),
              defaultAgentId: compatibilityOwnerAgentId,
              projectedAgentRunIndex: projection?.state.rowContext.projectedAgentRuns,
              physicalPaths: read?.physicalPaths ?? projection?.physicalPaths,
            })
          : null;
      const sessionSnapshot = buildGatewaySessionSnapshot({
        sessionRow,
        agentId: eventAgentId,
        activeRunState,
      });
      const bodiesOptional = (client: GatewayClient) =>
        hasGatewayClientCap(
          client.connect.caps,
          GATEWAY_CLIENT_CAPS.ROSTER_MESSAGE_BODIES_OPTIONAL,
        );
      // Custom-role bodies (plugin and extension records) are read only by exact
      // subscribers and body-requesting clients, so roster frames omit them for everyone else.
      const customRole = asOptionalRecord(message)?.role === "custom";
      const omitMessage = (client: GatewayClient) =>
        (customRole || bodiesOptional(client)) &&
        !(client.includeSessionMessageBodies ?? client.connect.includeSessionMessageBodies) &&
        !broadcastKeys.some((key) =>
          params.sessionMessageSubscribers.get(key).has(client.connId ?? ""),
        );
      const messageProjectionParams =
        message === undefined
          ? undefined
          : {
              sessionKey,
              ...(eventAgentId ? { agentId: eventAgentId } : {}),
              message,
              resolveCronJobName,
              transcriptPosition,
              ...(typeof update.messageId === "string" ? { messageId: update.messageId } : {}),
              ...(messageSeq !== undefined ? { messageSeq } : {}),
              ...(update.runId ? { runId: update.runId } : {}),
              sessionSnapshot,
            };
      const projected =
        messageProjectionParams && projectSessionMessagePayload(messageProjectionParams);
      if (projected?.deferredAssistantError) {
        return;
      }
      const historyReset =
        message === undefined ||
        projected?.requiresHistoryReset ||
        (Boolean(projected?.payload) && requiresChannelMentionDisplayRead(message));
      const tool = asOptionalRecord(message);
      const receipt =
        tool?.role === "toolResult"
          ? tool
          : tool?.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE
            ? asOptionalRecord(tool.details)
            : undefined;
      const skipReceipt =
        !historyReset &&
        activeRunState?.active === true &&
        !sessionRow?.incognito &&
        receipt !== undefined &&
        receipt.isError !== true &&
        !receipt.subagentCompletions &&
        !receipt.subagentCollectionErrors &&
        receipt.toolName !== "agents_wait" &&
        receipt.toolName !== "sessions_spawn" &&
        !parseCronRunScopeSuffix(sessionKey).runId;
      const broadcastOptions = {
        sessionEventSubscriptionKeys: broadcastKeys,
        prepareSessionProjection:
          read && projection
            ? prepareSessionEventProjection(projection, read, {
                ancestors,
                encodeMessage: true,
                reuseEnvelope: true,
                omitMessage,
                // Only optional-body clients drop whole receipt frames; others keep the row update.
                skipRosterFrame: skipReceipt
                  ? (client: GatewayClient) => bodiesOptional(client) && omitMessage(client)
                  : undefined,
              })
            : undefined,
      };
      if (!historyReset && projected?.payload) {
        params.broadcastToConnIds("session.message", projected.payload, connIds, broadcastOptions);
        return;
      }
      if (
        !historyReset &&
        !projected?.payload &&
        messageProjectionParams &&
        read &&
        projection &&
        readPluginSteeringId(message)
      ) {
        const controlUiProjection = projectSessionMessagePayload({
          ...messageProjectionParams,
          includePluginSteering: true,
        });
        if (controlUiProjection.payload) {
          params.broadcastToConnIds("session.message", controlUiProjection.payload, connIds, {
            sessionEventSubscriptionKeys: broadcastKeys,
            prepareSessionProjection: prepareSessionEventProjection(projection, read, {
              ancestors,
              encodeMessage: true,
              reuseEnvelope: true,
              omitMessage,
              controlUiOnly: true,
            }),
          });
        }
      }

      const recipients = historyReset ? connIds : params.sessionEventSubscribers.getAll();
      if (!historyReset && !hasSessionChangeReceivers(recipients)) {
        return;
      }
      const activityMessage = publicationFailed ? update.message : message;
      params.broadcastToConnIds(
        "sessions.changed",
        {
          sessionKey,
          ...(eventAgentId ? { agentId: eventAgentId } : {}),
          phase: "message",
          ts: Date.now(),
          ...(historyReset
            ? (coalesced?.activity ?? sessionMessageActivity(activityMessage, update.runId))
            : undefined),
          ...(!historyReset && typeof update.messageId === "string"
            ? { messageId: update.messageId }
            : {}),
          ...(!historyReset && messageSeq !== undefined ? { messageSeq } : {}),
          ...sessionSnapshot,
        },
        recipients,
        historyReset ? broadcastOptions : { dropIfSlow: true, ...broadcastOptions },
      );
    },
  );
  return publicationFailed ? false : undefined;
}
