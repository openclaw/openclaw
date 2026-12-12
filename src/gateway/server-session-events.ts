// Projects transcript and lifecycle updates to websocket subscribers.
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
import type { InternalSessionTranscriptUpdate } from "../sessions/transcript-events.js";
import { createDeferredCore } from "../shared/deferred.js";
import { requiresChannelMentionDisplayRead } from "./chat-display-projection.channel-mentions.js";
import { isPendingAssistantError } from "./chat-display-projection.core.js";
import { prepareForwardedMessageCronJobNameResolver } from "./chat-display-projection.cron.js";
import { readPluginSteeringId } from "./chat-display-projection.history.js";
import { projectChatDisplayMessage } from "./chat-display-projection.js";
import type {
  GatewayBroadcastOpts,
  GatewayBroadcastToConnIdsFn,
} from "./server-broadcast-types.js";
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
import { prepareSessionEventProjection } from "./session-event-projection.js";
import {
  resolvePrivateSessionEventBroadcastScope,
  resolveSessionEventAgentScope,
  type SessionEventAgentScope,
} from "./session-request-agent.js";
import type { SessionRosterRefresh } from "./session-roster-event-pacing.js";
import type { SessionRowReadView } from "./session-row-prepared-read.js";
import { isCurrentGeneration, type MaterializedRow } from "./session-row-projection-record.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import {
  resolveSessionSubscriptionKey,
  resolveSessionSubscriptionKeys,
} from "./session-subscription-keys.js";
import { projectSessionMessagePayload } from "./session-transcript-message.js";
import {
  readSessionMessageByIdAsync,
  readSessionMessageCountAsync,
} from "./session-transcript-readers.js";

type SessionEventSubscribers = Pick<SessionEventSubscriberRegistry, "getAll">;
type SessionMessageSubscribers = Pick<SessionMessageSubscriberRegistry, "get">;
type TranscriptPublisher = {
  broadcastToConnIds: GatewayBroadcastToConnIdsFn;
  sessionEventSubscribers: SessionEventSubscribers;
  sessionMessageSubscribers: SessionMessageSubscribers;
  getSessionRowProjection?: () => SessionRowProjection | undefined;
  resolveGatewayContext?: GatewayContextResolver;
};

function hasCompleteTranscriptTarget(update: InternalSessionTranscriptUpdate): boolean {
  return Boolean(
    normalizeOptionalString(update.target?.agentId) &&
    normalizeOptionalString(update.target?.sessionId) &&
    normalizeOptionalString(update.target?.sessionKey) &&
    normalizeOptionalString(update.target?.storePath),
  );
}

/** Creates a serialized broadcaster; false reports a temporary canonical-read failure. */
export function createTranscriptUpdateBroadcastHandler(params: TranscriptPublisher) {
  // Ordering is a per-transcript contract: subscribers merge each session's
  // updates independently, so lanes keyed by transcript identity keep message
  // order without one session's async seq reads stalling every other session.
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
      pending?: {
        identity?: string;
        coalesced: boolean;
        projection: SessionRowProjection | undefined;
        update: InternalSessionTranscriptUpdate;
      };
    }
  >();
  const unresolvedQueueKeys = new Set<string>();
  return (update: InternalSessionTranscriptUpdate): Promise<false | void> => {
    const projection = params.getSessionRowProjection?.();
    // Capture legacy ownership before the async queue can cross a same-id reset;
    // committed producer ownership always wins over a later session-store read.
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
    // Without an original incarnation, notify history instead of retargeting inline bytes.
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
    // Raw global is per-agent storage identity; its qualified aliases must share a lane.
    const laneKey =
      sessionKey && agentScope?.[1]
        ? resolveSessionSubscriptionKey(sessionKey, agentScope[1])
        : (sessionKey ?? normalizeOptionalString(update.sessionFile) ?? "");
    const queueKey = `${sessionKey ? "key" : "file"}:${laneKey}`;
    const tail = broadcastQueues.get(queueKey);
    // Only exact committed incarnations may share a reset. Unknown legacy
    // ownership and diagnostic-only assistant errors retain their existing path.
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
      tail.pending.coalesced = true;
      const pending = tail.pending.update;
      tail.pending.update = {
        target: pending.target,
        sessionKey: pending.sessionKey,
        agentId: pending.agentId,
        lifecycleRevision: pending.lifecycleRevision,
      };
      return tail.task;
    }
    const pending = { identity, projection, update: queuedUpdate, coalesced: false };
    // Unresolved legacy updates dispatch through the marker's logical owner.
    const queueAgentId =
      agentScope?.[1] ??
      (legacyMarker
        ? normalizeAgentId(legacyMarker.agentId)
        : agentId
          ? normalizeAgentId(agentId)
          : undefined);
    // Capture only earlier lane tails: resolving a marker must never wait on its successors.
    const earlier = sessionKey
      ? [
          ...(tail ? [tail] : []),
          ...[...unresolvedQueueKeys].flatMap((key) => broadcastQueues.get(key) ?? []),
        ]
      : broadcastQueues.values();
    const predecessors = [...new Set(earlier)].filter((queue) => {
      if (queue === tail) {
        return true;
      }
      if (queue.key !== undefined) {
        return !sessionKey || queue.key === laneKey;
      }
      // Different IDs prove distinct keys only inside the marker's original physical store.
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
      // A newer keyed tail already depends on this marker; never replace that successor.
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
          pending.update,
          agentScope,
          projection,
          markerCaptured,
          sessionKey ? undefined : joinQueue,
        );
        // A reset requests history reconciliation, not delivery of each collapsed
        // message. Keep its source fallback until history actually replaces it.
        return pending.coalesced ? false : published;
      } catch (error) {
        // A rejected publication cannot prove delivery: invalidate history so followers
        // refetch the durable transcript. The caller still logs and keeps the source fallback.
        // Pending assistant errors keep their deferral; marker-only legacy updates name no session.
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
      // Drop drained lanes so idle sessions do not accumulate map entries.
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
  params: TranscriptPublisher,
  update: InternalSessionTranscriptUpdate,
  capturedAgentScope: SessionEventAgentScope | undefined,
  projection: SessionRowProjection | undefined,
  markerCaptured: ReturnType<SessionRowProjection["capture"]>,
  joinQueue?: (key: string) => Promise<void>,
): Promise<false | void> {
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
        // This probe checks visibility only; it does not publish sender labels.
        projectChatDisplayMessage(update.message, { resolveCronJobName: () => undefined }))
    ) {
      return;
    }
  }
  const lifecycleRevision = normalizeOptionalString(update.lifecycleRevision);
  const lifecycleIsCurrent = () => {
    if (!lifecycleRevision) {
      return true;
    }
    const current = readTranscriptUpdateLifecycleOwner(update, projection);
    return Boolean(
      current && (!current.lifecycleRevision || current.lifecycleRevision === lifecycleRevision),
    );
  };
  if (!eventAgentId && !compatibilityOwnerAgentId && !parseAgentSessionKey(sessionKey)) {
    if (!lifecycleIsCurrent()) {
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
  if (message !== undefined && update.messageId && completeTarget && targetSessionId) {
    // A queued append can cross a rewrite. Read content and placement together;
    // never attach a new generation to the producer's stale queued payload.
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
    // Updates from raw transcript events may not carry seq; fall back to the
    // current transcript line count for cursor-compatible live history.
    // Prepared rows reconcile pending facts, including entries left unread by store discovery.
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
  const query = routingAgentId
    ? { key: sessionKey, agentId: routingAgentId, storePath: publicationStorePath }
    : undefined;
  const omitMessage = (client: GatewayClient) =>
    hasGatewayClientCap(client.connect.caps, GATEWAY_CLIENT_CAPS.ROSTER_MESSAGE_BODIES_OPTIONAL) &&
    !(client.includeSessionMessageBodies ?? client.connect.includeSessionMessageBodies) &&
    !broadcastKeys.some((key) =>
      params.sessionMessageSubscribers.get(key).has(client.connId ?? ""),
    );
  await withPreparedEventRow(projection, query, (read, ancestors, record) => {
    if (params.getSessionRowProjection?.() !== projection) {
      return;
    }
    if (!markerIsCurrent()) {
      return;
    }
    // A reset can retain sessionId; consume current ownership after awaited reads.
    if (!lifecycleIsCurrent()) {
      return;
    }
    const sessionSnapshot =
      read && record
        ? presentTranscriptSessionRow(params, sessionKey, agentScope, read, record)
        : undefined;
    const broadcastOptions: GatewayBroadcastOpts = {
      sessionEventSubscriptionKeys: broadcastKeys,
      prepareSessionProjection:
        read && projection
          ? prepareSessionEventProjection(projection, read, {
              ancestors,
              encodeMessage: true,
              reuseEnvelope: true,
              omitMessage,
            })
          : undefined,
    };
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
    // Do not invalidate history for a recoverable attempt: a refetch could
    // publish its durable error row before the owning run settles.
    if (projected?.deferredAssistantError) {
      return;
    }
    const historyReset =
      message === undefined ||
      projected?.requiresHistoryReset ||
      (Boolean(projected?.payload) && requiresChannelMentionDisplayRead(message));
    const publish = (
      event: "session.message" | "sessions.changed",
      payload: Record<string, unknown>,
      recipients: ReadonlySet<string>,
      options: GatewayBroadcastOpts,
    ) => {
      let deferRoster = false;
      if (
        projection &&
        record &&
        query &&
        record.key === sessionKey &&
        !record.privateSource &&
        params.sessionEventSubscribers.getAll().size > 0
      ) {
        const roster = sessionEventPublicationRows(projection).roster;
        const transcriptMessage = asOptionalRecord(message);
        const role = transcriptMessage?.role;
        const isToolActivity =
          role === "toolResult" ||
          (role === "custom" && transcriptMessage?.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE);
        if (isToolActivity && !historyReset && sessionSnapshot?.hasActiveRun === true) {
          const barrier = JSON.stringify([
            update.runId,
            sessionSnapshot.status,
            sessionSnapshot.activeRunIds,
            sessionSnapshot.startedAt,
            sessionSnapshot.endedAt,
            sessionSnapshot.lastRunId,
            sessionSnapshot.lastRunError,
            sessionSnapshot.unread,
            sessionSnapshot.lastReadAt,
            sessionSnapshot.markedUnreadAt,
            sessionSnapshot.lastActivityAt,
            sessionSnapshot.archivedAt,
            sessionSnapshot.visibility,
          ]);
          const receipt = {
            sessionKey,
            agentId: eventAgentId,
            messageId: payload.messageId,
            messageSeq: payload.messageSeq,
            runId: payload.runId,
            senderIsOwner: payload.senderIsOwner,
            ...(event === "session.message" ? { message: { role } } : { phase: "message" }),
          };
          deferRoster = roster.offer(
            record.generation,
            barrier,
            { event, payload: receipt },
            prepareTranscriptRosterRefresh({
              params,
              projection,
              query,
              generation: record.generation,
              agentScope,
              broadcastKeys,
              omitMessage,
            }),
          );
        } else {
          roster.supersede(record.generation);
        }
      }
      params.broadcastToConnIds(
        event,
        payload,
        recipients,
        deferRoster
          ? { ...options, rosterSessionRecipients: { only: false, matches: omitMessage } }
          : options,
      );
    };
    if (!historyReset && projected?.payload) {
      publish("session.message", projected.payload, connIds, broadcastOptions);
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

    // Resets invalidate both audiences; hidden messages notify only broad session listeners.
    const recipients = historyReset ? connIds : params.sessionEventSubscribers.getAll();
    if (!historyReset && !hasSessionChangeReceivers(recipients)) {
      return;
    }
    publish(
      "sessions.changed",
      {
        sessionKey,
        ...(eventAgentId ? { agentId: eventAgentId } : {}),
        phase: "message",
        ts: Date.now(),
        ...(!historyReset && typeof update.messageId === "string"
          ? { messageId: update.messageId }
          : {}),
        ...(!historyReset && messageSeq !== undefined ? { messageSeq } : {}),
        ...sessionSnapshot,
      },
      recipients,
      historyReset ? broadcastOptions : { dropIfSlow: true, ...broadcastOptions },
    );
  });
  return publicationFailed ? false : undefined;
}

function presentTranscriptSessionRow(
  params: TranscriptPublisher,
  sessionKey: string,
  [eventAgentId, routingAgentId, compatibilityOwnerAgentId]: SessionEventAgentScope,
  read: SessionRowReadView,
  record: MaterializedRow,
) {
  const sessionRow = read.present(record);
  const activeRunState =
    sessionRow.key !== "global" || routingAgentId !== undefined || compatibilityOwnerAgentId
      ? resolveVisibleActiveSessionRunState({
          storePath: record.storeTarget.storePath,
          resolveGatewayContext: params.resolveGatewayContext,
          requestedKey: sessionKey,
          canonicalKey: sessionRow.key,
          sessionId: sessionRow.sessionId,
          agentId: routingAgentId,
          defaultAgentId: compatibilityOwnerAgentId,
          projectedAgentRunIndex: read.state.rowContext.projectedAgentRuns,
          physicalPaths: read.physicalPaths,
        })
      : null;
  return buildGatewaySessionSnapshot({ sessionRow, agentId: eventAgentId, activeRunState });
}

function prepareTranscriptRosterRefresh(input: {
  params: TranscriptPublisher;
  projection: SessionRowProjection;
  query: { key: string; agentId: string; storePath?: string };
  generation: MaterializedRow["generation"];
  agentScope: SessionEventAgentScope;
  broadcastKeys: readonly string[];
  omitMessage: (client: GatewayClient) => boolean;
}): SessionRosterRefresh {
  const { params, projection, query, agentScope, broadcastKeys, omitMessage } = input;
  return async (takeLatest) => {
    const isCurrent = () => params.getSessionRowProjection?.() === projection;
    if (!params.sessionEventSubscribers.getAll().size || !isCurrent()) {
      return;
    }
    const publish = (
      event: "session.message" | "sessions.changed",
      payload: Record<string, unknown>,
      prepareSessionProjection: NonNullable<GatewayBroadcastOpts["prepareSessionProjection"]>,
    ) => {
      params.broadcastToConnIds(event, payload, params.sessionEventSubscribers.getAll(), {
        sessionEventSubscriptionKeys: broadcastKeys,
        rosterSessionRecipients: { only: true, matches: omitMessage },
        prepareSessionProjection,
      });
    };
    let settled = false;
    const prepare = () =>
      withPreparedEventRow(projection, query, (read, ancestors, record) => {
        if (
          !isCurrent() ||
          (record &&
            (record.privateSource ||
              !isCurrentGeneration({ key: query.key, generation: input.generation }, record)))
        ) {
          settled = true;
          return;
        }
        if (!read || !record) {
          return;
        }
        const snapshot = presentTranscriptSessionRow(params, query.key, agentScope, read, record);
        const latest = takeLatest();
        settled = true;
        if (!latest) {
          return;
        }
        const { event, payload } = latest;
        publish(
          event,
          {
            ...payload,
            ...(event === "sessions.changed" ? { ts: Date.now() } : {}),
            ...snapshot,
          },
          prepareSessionEventProjection(projection, read, {
            ancestors,
            reuseEnvelope: true,
            omitMessage: () => true,
          }),
        );
      });
    await prepare().catch(() => undefined);
    if (settled) {
      return;
    }
    try {
      await prepare();
    } finally {
      if (!settled && isCurrent() && takeLatest()) {
        publish(
          "sessions.changed",
          {
            sessionKey: query.key,
            ...(agentScope[0] ? { agentId: agentScope[0] } : {}),
            phase: "message",
            ts: Date.now(),
          },
          () => undefined,
        );
      }
    }
  };
}
