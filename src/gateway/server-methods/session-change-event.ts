import { CHAT_INPUT_ECHO } from "../../../packages/gateway-protocol/src/server-capabilities.js";
import { runWithoutSessionActorStorage } from "../../config/sessions/session-actor-storage-binding.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessageWithCode } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { runOutsideAsyncWorkScope } from "../../shared/async-work-scope.js";
import { bumpGatewayAccessRevision } from "../gateway-access-revision.js";
import { hasSessionChangeReceivers } from "../session-change-receivers.js";
import { buildGatewaySessionSnapshot } from "../session-event-payload.js";
import {
  drainSessionEventPublications,
  mergeSessionEventInputs,
  sameGeneration,
  sessionEventInputs,
  type SessionEventInputs,
  sessionEventPublicationRows,
} from "../session-event-prepared-row.js";
import { prepareSessionEventProjection } from "../session-event-projection.js";
import {
  resolvePrivateSessionEventBroadcastScope,
  resolveSessionEventAgentScope,
  type SessionEventAgentScope,
} from "../session-request-agent.js";
import type { SessionRowReadView } from "../session-row-prepared-read.js";
import {
  captureIncognitoEventOwner,
  getSessionRowProjection,
  type IncognitoEventOwner,
  isCurrentIncognitoEvent,
  matchesInputOwner,
} from "../session-row-projection-access.js";
import { resolveSessionStoreKey } from "../session-store-key.js";
import {
  resolveSessionSubscriptionKey,
  resolveSessionSubscriptionKeys,
} from "../session-subscription-keys.js";
import { resolveVisibleActiveSessionRunState } from "./session-active-runs.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

type SessionChangedPayload = SessionEventInputs & {
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  reason: string;
  compacted?: boolean;
  catalogChanged?: true;
};

type SessionChangeContext = Pick<
  GatewayRequestContext,
  | "broadcastToConnIds"
  | "getRuntimeConfig"
  | "resolveGatewayContext"
  | "sessionRowProjectionOwner"
  | "getSessionEventSubscriberConnIds"
  | "getSessionMessageSubscriberConnIds"
  | "workerSessionPlacementService"
  | "mentionInbox"
>;

type SessionChange = {
  payload: SessionChangedPayload;
  echoOnly?: boolean;
  inputs?: SessionEventInputs;
  inputGeneration?: string | symbol;
  scope: SessionEventAgentScope | null;
  incognito?: IncognitoEventOwner;
};

type SessionChangeOwner = {
  pending: Map<string, PendingSessionChange>;
  registerStop?: () => () => void;
  unregister?: () => void;
};

type PendingSessionChange = {
  context: SessionChangeContext;
  owner: SessionChangeOwner;
  key: string;
  trailing: SessionChange[];
  catalogChanged: boolean;
  due: boolean;
  firstDeferredAt?: number;
  timer: ReturnType<typeof setTimeout> | null;
  work?: Promise<void>;
};

const SESSIONS_CHANGED_DEBOUNCE_MS = 100;
const SESSIONS_CHANGED_MAX_WAIT_MS = 500;
const log = createSubsystemLogger("gateway/session-events");
const sessionChangeOwners = new WeakMap<object, SessionChangeOwner>();
const pendingSessionChanges = new Set<PendingSessionChange>();
const lacksInputEcho = (client: GatewayClient) => !client.connect.caps?.includes(CHAT_INPUT_ECHO);

function ownerFor(context: object): SessionChangeOwner {
  let owner = sessionChangeOwners.get(context);
  if (!owner) {
    owner = { pending: new Map() };
    sessionChangeOwners.set(context, owner);
  }
  return owner;
}

function registerPendingLifetime(owner: SessionChangeOwner): void {
  owner.unregister ??= owner.registerStop?.();
}

export function attachSessionChangeEventLifetime(
  context: object,
  registerStop: () => () => void,
): void {
  const owner = ownerFor(context);
  owner.registerStop = registerStop;
  if (owner.pending.size > 0) {
    registerPendingLifetime(owner);
  }
}

function sessionChangeKey(
  cfg: OpenClawConfig,
  payload: SessionChangedPayload,
  scope: SessionEventAgentScope | null,
) {
  const routingAgentId = scope?.[1];
  const key =
    payload.sessionKey && routingAgentId
      ? resolveSessionStoreKey({
          cfg,
          sessionKey: payload.sessionKey,
          storeAgentId: routingAgentId,
        })
      : (payload.sessionKey ?? "");
  return `${routingAgentId ?? payload.agentId ?? ""}\0${key}`;
}

function matchesChangedSession(payload: SessionChangedPayload, sessionId: string | undefined) {
  return !payload.sessionId || payload.sessionId === sessionId;
}

function snapshotTarget(payload: SessionChangedPayload, scope: SessionEventAgentScope | null) {
  return payload.reason !== "delete" &&
    payload.sessionKey &&
    scope?.[1] &&
    (scope[0] || scope[2] || parseAgentSessionKey(payload.sessionKey))
    ? { key: payload.sessionKey, agentId: scope[1] }
    : undefined;
}

function resolveSessionDrain(
  context: SessionChangeContext,
  payload: SessionChangedPayload,
  scope: SessionEventAgentScope | null,
  eventReceivers: ReadonlySet<string>,
): { connIds: ReadonlySet<string>; subscriptionKey: string } | undefined {
  if (!payload.sessionKey || !scope?.[1] || !["reset", "delete", "new"].includes(payload.reason)) {
    return undefined;
  }
  const key = resolveSessionStoreKey({
    cfg: context.getRuntimeConfig(),
    sessionKey: payload.sessionKey,
    storeAgentId: scope[1],
  });
  const subscriptionKey = resolveSessionSubscriptionKey(key, scope[1]);
  const messageReceivers = context.getSessionMessageSubscriberConnIds?.(subscriptionKey);
  return {
    connIds: new Set([...eventReceivers, ...(messageReceivers ?? [])]),
    subscriptionKey,
  };
}

function broadcastSessionsChanged(
  context: SessionChangeContext,
  { payload, scope, inputs, inputGeneration, echoOnly }: SessionChange,
  mode: "caller-prepared" | "snapshot-or-invalidate" | "invalidate",
  read?: SessionRowReadView,
): void {
  if (scope === null || (echoOnly && !payload.sessionKey)) {
    return;
  }
  const connIds = context.getSessionEventSubscriberConnIds();
  const [eventAgentId, routingAgentId, compatibilityOwnerAgentId] = scope;
  const routingOptions = {
    ...(routingAgentId ? { agentId: routingAgentId } : {}),
    dropIfSlow: true,
  };
  const eventPayload = {
    ...payload,
    ...(eventAgentId ? { agentId: eventAgentId } : {}),
    ts: Date.now(),
  };
  const drain = resolveSessionDrain(context, payload, scope, connIds);
  if (drain && drain.connIds.size > 0) {
    context.broadcastToConnIds(
      "socket.drain",
      { ...eventPayload, agentId: routingAgentId },
      drain.connIds,
      {
        ...routingOptions,
        sessionKeys: [drain.subscriptionKey],
        dropIfSlow: false,
      },
    );
  }
  if (!hasSessionChangeReceivers(connIds)) {
    return;
  }
  const broadcastInvalidation = () => {
    if (echoOnly) {
      const { sessionKey, reason, ts } = eventPayload;
      const notice = { sessionKey, agentId: eventAgentId, reason, ts, inputIdsIncomplete: true };
      return context.broadcastToConnIds("sessions.changed", notice, connIds, {
        ...routingOptions,
        ...resolvePrivateSessionEventBroadcastScope(sessionKey, scope),
        dropIfSlow: false,
        prepareSessionProjection: () => (client) =>
          lacksInputEcho(client) ? undefined : { payload: notice },
      });
    }
    if (payload.sessionKey) {
      context.broadcastToConnIds(
        "sessions.changed",
        {
          ...eventPayload,
          ...(routingAgentId
            ? {
                sessionKey: resolveSessionStoreKey({
                  cfg: context.getRuntimeConfig(),
                  sessionKey: payload.sessionKey,
                  storeAgentId: routingAgentId,
                }),
                agentId: routingAgentId,
              }
            : {}),
        },
        new Set<string>(),
        routingOptions,
      );
    }
    context.broadcastToConnIds(
      "sessions.changed",
      {
        reason: "update",
        ...(routingAgentId ? { agentId: routingAgentId } : {}),
        ...(payload.catalogChanged ? { catalogChanged: true } : {}),
        ts: eventPayload.ts,
      },
      connIds,
      routingOptions,
    );
  };
  if (mode === "invalidate" || (echoOnly && !read)) {
    broadcastInvalidation();
    return;
  }
  const projection = getSessionRowProjection(context);
  const broadcastOptions = {
    ...routingOptions,
    sessionEventSubscriptionKeys:
      payload.sessionKey && routingAgentId
        ? resolveSessionSubscriptionKeys(
            payload.sessionKey,
            routingAgentId,
            compatibilityOwnerAgentId,
          )
        : [],
    ...resolvePrivateSessionEventBroadcastScope(payload.sessionKey, scope),
    ...(read && projection
      ? {
          prepareSessionProjection: prepareSessionEventProjection(projection, read, {
            reuseEnvelope: true,
            skipRosterFrame: echoOnly ? lacksInputEcho : undefined,
          }),
        }
      : {}),
  };
  const query = snapshotTarget(payload, scope);
  if (!query) {
    context.broadcastToConnIds(
      "sessions.changed",
      { ...eventPayload, ...(inputs ? { inputIdsIncomplete: true } : {}) },
      connIds,
      broadcastOptions,
    );
    return;
  }
  let preparedRow: ReturnType<SessionRowReadView["describe"]>;
  let currentRow: ReturnType<SessionRowReadView["present"]> | undefined;
  try {
    preparedRow = read ? read.describe(query) : projection?.describe(query);
    currentRow = preparedRow
      ? read
        ? read.present(preparedRow)
        : projection?.present(preparedRow)
      : undefined;
  } catch (error) {
    if (mode === "caller-prepared") {
      throw error;
    }
    log.warn("Session change preparation failed", { error: formatErrorMessageWithCode(error) });
    broadcastInvalidation();
    return;
  }
  if (echoOnly && !preparedRow) {
    return broadcastInvalidation();
  }
  const sessionRow = matchesChangedSession(payload, currentRow?.sessionId) ? currentRow : null;
  const staleInputs =
    inputs?.inputIds &&
    (!preparedRow ||
      (mode !== "caller-prepared" && inputGeneration !== preparedRow.generation) ||
      (currentRow && !sessionRow));
  const activeRunState =
    sessionRow && preparedRow && (sessionRow.key !== "global" || routingAgentId !== undefined)
      ? resolveVisibleActiveSessionRunState({
          storePath: preparedRow.storeTarget.storePath,
          resolveGatewayContext: context.resolveGatewayContext,
          requestedKey: payload.sessionKey ?? sessionRow.key,
          canonicalKey: sessionRow.key,
          sessionId: sessionRow.sessionId,
          agentId: routingAgentId,
          defaultAgentId: compatibilityOwnerAgentId,
          projectedAgentRunIndex: projection?.state.rowContext.projectedAgentRuns,
          physicalPaths: read?.physicalPaths ?? projection?.physicalPaths,
        })
      : null;
  context.broadcastToConnIds(
    "sessions.changed",
    {
      ...eventPayload,
      ...(staleInputs ? { inputIdsIncomplete: true } : inputs),
      ...(sessionRow
        ? {
            ...buildGatewaySessionSnapshot({
              sessionRow,
              agentId: eventAgentId,
              activeRunState,
              status: payload.reason === "send" ? "running" : undefined,
            }),
            ...(context.workerSessionPlacementService
              ? {
                  placement: sessionRow.placement ?? null,
                  placementMove: sessionRow.placementMove ?? null,
                }
              : {}),
          }
        : {}),
    },
    connIds,
    {
      ...broadcastOptions,
      ...(sessionRow?.key ? { sessionKeys: [sessionRow.key] } : {}),
    },
  );
}

function releasePendingSessionChange(pending: PendingSessionChange): void {
  pendingSessionChanges.delete(pending);
  pending.owner.pending.delete(pending.key);
  if (pending.owner.pending.size === 0) {
    pending.owner.unregister?.();
    pending.owner.unregister = undefined;
  }
}

async function publishSessionChange(context: SessionChangeContext, change: SessionChange) {
  const { payload, scope, incognito } = change;
  const projection = getSessionRowProjection(context);
  const query = incognito?.query ?? snapshotTarget(payload, scope);
  const invalidate = (currentOwner = false) =>
    broadcastSessionsChanged(
      context,
      incognito && !currentOwner
        ? { ...change, payload: { reason: "update", catalogChanged: payload.catalogChanged } }
        : change,
      "invalidate",
    );
  if (
    incognito &&
    (!incognito.record ||
      incognito.projection !== projection ||
      !matchesChangedSession(payload, incognito.record.entry?.sessionId))
  ) {
    invalidate();
    return;
  }
  let publicationStarted = false;
  const broadcast = (read?: SessionRowReadView) => {
    publicationStarted = true;
    if (change.inputs && projection !== getSessionRowProjection(context)) {
      invalidate();
      return;
    }
    if (incognito && !isCurrentIncognitoEvent(incognito, getSessionRowProjection(context), read)) {
      invalidate();
      return;
    }
    broadcastSessionsChanged(context, change, "snapshot-or-invalidate", read);
  };
  try {
    if (query && projection) {
      await sessionEventPublicationRows(projection).withPreparedExactRows(
        () => [query],
        broadcast,
        { includeAncestors: true },
      );
    } else {
      broadcast();
    }
  } catch (error) {
    if (publicationStarted) {
      throw error;
    }
    log.warn("Session change preparation failed", { error: formatErrorMessageWithCode(error) });
    // A live plugin still needs the keyed notice. Subscribers only get a refresh.
    let currentOwner = false;
    if (incognito) {
      try {
        currentOwner = isCurrentIncognitoEvent(
          incognito,
          getSessionRowProjection(context),
          "unprepared",
        );
      } catch (ownerError) {
        log.warn("Session change owner check failed", {
          error: formatErrorMessageWithCode(ownerError),
        });
      }
    }
    invalidate(currentOwner);
  }
}

function startPendingSessionChange(pending: PendingSessionChange, leading?: SessionChange): void {
  if (pending.work) {
    return;
  }
  const drain = async () => {
    await Promise.resolve();
    if (leading) {
      await publishSessionChange(pending.context, leading);
    }
    while (pending.due) {
      const next = pending.trailing.shift();
      if (!next) {
        break;
      }
      await publishSessionChange(pending.context, next);
    }
  };
  pending.work = runWithoutSessionActorStorage(() => runOutsideAsyncWorkScope(drain))
    .catch((error: unknown) => {
      log.warn("Session change publication failed", { error: formatErrorMessageWithCode(error) });
    })
    .then(() => {
      pending.work = undefined;
      if (pending.due && pending.trailing.length) {
        startPendingSessionChange(pending);
      } else if (!pending.timer) {
        releasePendingSessionChange(pending);
      }
    });
}

function finishPendingSessionChange(pending: PendingSessionChange): void {
  if (pending.timer) {
    clearTimeout(pending.timer);
    pending.timer = null;
  }
  pending.due = true;
  if (pending.trailing.length) {
    startPendingSessionChange(pending);
  } else if (!pending.work) {
    releasePendingSessionChange(pending);
  }
}

export async function flushPendingSessionsChangedEvents(context?: object): Promise<void> {
  for (;;) {
    const pending = [...pendingSessionChanges].filter(
      (entry) => !context || entry.context === context,
    );
    if (!pending.length) {
      return;
    }
    pending.forEach(finishPendingSessionChange);
    await Promise.all(pending.flatMap((entry) => (entry.work ? [entry.work] : [])));
    const projections = new Set(
      pending.flatMap((entry) => getSessionRowProjection(entry.context) ?? []),
    );
    await Promise.all([...projections].map(drainSessionEventPublications));
  }
}

export function emitSessionsChanged(
  context: SessionChangeContext,
  event: SessionChangedPayload,
  options: {
    accessChanged?: boolean;
    rowScope?: "runtime";
    rowAlreadyPublished?: boolean;
    preparedPublication?: boolean;
    sessionRows?: SessionRowReadView;
    inputOwner?: { sessionId: string; storePath: string; lifecycleRevision?: string };
    catalogOnly?: boolean;
  } = {},
): void {
  const { inputIds: _ids, inputIdsIncomplete: _incomplete, ...payload } = event;
  const catalogOnly = options.catalogOnly && payload.reason === "groups" && !payload.sessionKey;
  if (!options.preparedPublication && !options.rowAlreadyPublished && !catalogOnly) {
    sessionChanges.emit(
      payload.sessionKey
        ? {
            sessionKey: payload.sessionKey,
            ...(payload.agentId ? { agentId: payload.agentId } : {}),
            ...(options.rowScope
              ? { scope: options.rowScope, facts: { kind: "unchanged" as const } }
              : {}),
          }
        : { all: true, scope: "sessions" },
    );
  }
  if (!catalogOnly && options.accessChanged !== false) {
    bumpGatewayAccessRevision();
  }
  if (!catalogOnly && options.rowScope !== "runtime") {
    void context.mentionInbox?.invalidateAsync(payload.sessionKey);
  }
  const connIds = context.getSessionEventSubscriberConnIds();
  if (!hasSessionChangeReceivers(connIds) && !context.getSessionMessageSubscriberConnIds) {
    return;
  }
  const cfg = context.getRuntimeConfig();
  const scope: SessionEventAgentScope | null = payload.sessionKey
    ? resolveSessionEventAgentScope(cfg, payload.sessionKey, payload.agentId)
    : [payload.agentId, payload.agentId, undefined];
  if (
    !hasSessionChangeReceivers(connIds) &&
    !resolveSessionDrain(context, payload, scope, connIds)?.connIds.size
  ) {
    return;
  }
  let inputs = payload.sessionKey ? sessionEventInputs(event) : undefined;
  if (options.preparedPublication && payload.sessionKey) {
    return broadcastSessionsChanged(
      context,
      { payload, scope, inputs },
      "caller-prepared",
      options.sessionRows,
    );
  }
  const query = snapshotTarget(payload, scope);
  const projection = query ? getSessionRowProjection(context) : undefined;
  const incognito = query ? captureIncognitoEventOwner(cfg, projection, query) : undefined;
  const captured =
    inputs?.inputIds && (incognito ? incognito.record : query && projection?.capture(query));
  const inputOwner = options.inputOwner;
  const sameInputOwner = !inputOwner || matchesInputOwner(inputOwner, captured, projection);
  const inputGeneration = sameInputOwner ? captured?.generation : undefined;
  if (inputs && inputGeneration === undefined) {
    inputs = { inputIdsIncomplete: true };
  }
  const change: SessionChange = { payload, scope, incognito, inputs, inputGeneration };
  const publicationKey = sessionChangeKey(cfg, payload, scope);
  const owner = ownerFor(context);
  const pending = owner.pending.get(publicationKey);
  if (pending) {
    pending.catalogChanged ||= payload.catalogChanged === true;
    if (pending.catalogChanged) {
      payload.catalogChanged = true;
    }
    if (payload.reason === "agent.input.settled") {
      const staged = pending.trailing.find((item) => item.payload.reason === "send");
      if (staged) {
        staged.echoOnly = true;
      }
    }
    const index = pending.trailing.findIndex((item) =>
      inputs ? item.payload.reason === payload.reason : !item.inputs,
    );
    const previous = index < 0 ? undefined : pending.trailing.splice(index, 1)[0];
    const same = sameGeneration(previous?.incognito?.record, incognito?.record);
    if (previous?.inputs && inputs && same) {
      const sameSession =
        previous.scope &&
        previous.payload.sessionId === payload.sessionId &&
        previous.inputGeneration === inputGeneration;
      change.inputs = sameSession
        ? mergeSessionEventInputs(previous.inputs, inputs)
        : { inputIdsIncomplete: true };
    }
    pending.trailing.push(change);
    if (pending.due) {
      startPendingSessionChange(pending);
      return;
    }
    pending.firstDeferredAt ??= Date.now();
    if (pending.timer) {
      clearTimeout(pending.timer);
    }
    const maxWaitRemaining = pending.firstDeferredAt + SESSIONS_CHANGED_MAX_WAIT_MS - Date.now();
    pending.timer = setTimeout(
      () => finishPendingSessionChange(pending),
      Math.max(0, Math.min(SESSIONS_CHANGED_DEBOUNCE_MS, maxWaitRemaining)),
    ).unref();
    return;
  }
  try {
    registerPendingLifetime(owner);
  } catch (error) {
    log.warn("Session change was not admitted", { error: formatErrorMessageWithCode(error) });
    return;
  }
  const next: PendingSessionChange = {
    context,
    owner,
    key: publicationKey,
    trailing: [],
    catalogChanged: payload.catalogChanged === true,
    due: false,
    timer: null,
  };
  owner.pending.set(publicationKey, next);
  pendingSessionChanges.add(next);
  next.timer = setTimeout(
    () => finishPendingSessionChange(next),
    SESSIONS_CHANGED_DEBOUNCE_MS,
  ).unref();
  startPendingSessionChange(next, change);
}

export function emitSessionTitleChanged(
  context: SessionChangeContext,
  target: { sessionKey: string; sessionId?: string; agentId: string },
): void {
  try {
    emitSessionsChanged(
      context,
      { ...target, reason: "chat.title" },
      { accessChanged: false, rowScope: "runtime" },
    );
    void context.mentionInbox?.invalidateAsync(target.sessionKey);
  } catch (error) {
    log.warn("Session title state publication failed", {
      error: formatErrorMessageWithCode(error),
    });
  }
}
