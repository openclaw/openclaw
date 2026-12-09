import {
  ErrorCodes,
  errorShape,
  validateSessionsMessagesSubscribeParams,
  validateSessionsMessagesUnsubscribeParams,
  validateSessionsNewChatShownParams,
  validateSessionsSubscribeParams,
  validateSessionsViewerPresenceFocusedParams,
  validateSessionsViewerPresenceSetParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { preloadShownChatModel } from "../chat-open-preload.js";
import { canSubscribeOperatorApprovals } from "../exec-approval-delivery.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { APPROVALS_SCOPE } from "../operator-scopes.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { sessionObserverScopeKey } from "../session-observer-model.js";
import { resolveRequestedSessionStoreTarget } from "../session-store-key.js";
import { resolveSessionSubscriptionKey } from "../session-subscription-keys.js";
import { resolveConfiguredAgentIdOrRespondError } from "./agent-id-shared.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import { retainSessionScopedRead } from "./session-scoped-read.js";
import { sessionsListHandler } from "./sessions-read.js";
import { requireSessionKey } from "./sessions-shared.js";
import type {
  GatewayRequestHandlerOptions,
  GatewayRequestHandlers,
  PreparedSessionApprovalReplay,
  RespondFn,
} from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

type ShownChatTarget = {
  agentId: string;
  sessionKey?: string;
  model?: string;
  agentRuntime?: string;
  /** The key a viewer declaration shows the chat under: it preloads only while that still holds. */
  shownKey?: string;
};

// Numbers the requests that preload shown chats in the order they arrive, and keeps the number of
// the newest one that queued a preload.
let shownChatRequests = 0;
let newestQueuingRequest = 0;

/**
 * Starts the preloads of the chats a request showed, after its answer. The caller's operator role
 * is admitted now, while the request is current; each preload loads only a model it may use.
 */
async function preloadShownChats(
  {
    client,
    context,
    hasCurrentClientAuthority,
  }: Pick<GatewayRequestHandlerOptions, "client" | "context" | "hasCurrentClientAuthority">,
  chats: readonly ShownChatTarget[],
): Promise<void> {
  // Only a provider's managed local server is ever preloaded; without one, nothing is admitted.
  const providers = Object.values(context.getRuntimeConfig().models?.providers ?? {});
  if (chats.length === 0 || !providers.some((provider) => provider?.localService)) {
    return;
  }
  // Taken before the admission, which can end after a newer request's admission does.
  const request = ++shownChatRequests;
  let operator: Awaited<ReturnType<typeof prepareGatewayOperatorRunAuthority>>;
  try {
    operator = await prepareGatewayOperatorRunAuthority({
      client,
      context,
      hasCurrentClientAuthority,
    });
  } catch {
    // A role that can't be read now preloads nothing; the chat's Send reads it again.
    return;
  }
  try {
    // A newer request queued preloads meanwhile: its chats are the ones on screen now.
    if (request < newestQueuingRequest) {
      return;
    }
    const connId = client?.connId?.trim();
    for (const { shownKey, ...chat } of chats) {
      // Whether the connection still shows the chat; its preload asks again when it starts.
      const isShown = shownKey
        ? () => Boolean(connId && context.sessionViewerPresence?.isViewedBy(connId, shownKey))
        : undefined;
      if (isShown && !isShown()) {
        continue;
      }
      // Only a request that queues a chat still on screen supersedes the requests before it.
      newestQueuingRequest = request;
      void preloadShownChatModel({
        ...chat,
        isShown,
        getConfig: () => context.getRuntimeConfig(),
        operator: operator?.authority,
        signal: context.requestEntryLifetime?.signal,
      });
    }
  } finally {
    operator?.release();
  }
}

export const sessionSubscriptionHandlers: GatewayRequestHandlers = {
  "sessions.subscribe": async (options) => {
    const { client, context, params, respond } = options;
    if (
      !assertValidParams(params, validateSessionsSubscribeParams, "sessions.subscribe", respond)
    ) {
      return;
    }
    const { includeMessageBodies, ...listParams } = params;
    const connId = client?.connId?.trim();
    if (client && connId) {
      if (includeMessageBodies !== undefined) {
        client.includeSessionMessageBodies = includeMessageBodies;
      }
      // Subscribe before projecting the snapshot so mutations during the read
      // become live events; the UI queues one trailing refresh when needed.
      context.subscribeSessionEvents(connId);
    }
    if (!connId || Object.keys(listParams).length === 0) {
      respond(true, { subscribed: Boolean(connId) }, undefined);
      return;
    }
    await sessionsListHandler({
      ...options,
      params: listParams,
      respond: (ok, payload, error, meta) => {
        respond(ok, ok ? { subscribed: true, list: payload } : undefined, error, meta);
      },
    });
  },
  "sessions.viewers.set": defineValidatedGatewayHandler(
    "sessions.viewers.set",
    validateSessionsViewerPresenceSetParams,
    async (options) => {
      const { params, client, context, respond } = options;
      const connId = client?.connId?.trim();
      const declarations = context.sessionViewerPresence;
      if (!connId || !declarations) {
        respondError(respond, ErrorCodes.UNAVAILABLE, "session viewer presence unavailable");
        return;
      }
      const cfg = context.getRuntimeConfig();
      const canonicalKeys: string[] = [];
      const chats = new Map<string, ShownChatTarget>();
      for (const rawKey of params.sessionKeys) {
        const trimmed = rawKey.trim();
        if (!trimmed) {
          respondError(respond, ErrorCodes.INVALID_REQUEST, "invalid sessions.viewers.set params");
          return;
        }
        const requested = resolveRequestedSessionStoreTarget(
          cfg,
          trimmed,
          parseAgentSessionKey(trimmed) ? undefined : params.agentId,
        );
        if (!requested.ok) {
          respond(false, undefined, requested.error);
          return;
        }
        const { agentId, sessionKey } = requested.value;
        const canonicalKey = sessionObserverScopeKey(sessionKey, agentId);
        canonicalKeys.push(canonicalKey);
        chats.set(canonicalKey, { agentId, sessionKey, shownKey: canonicalKey });
      }
      let shownKeys: readonly string[] = [];
      const sessionKeys = declarations.replace(connId, canonicalKeys, (keys) => {
        shownKeys = keys;
      });
      respond(true, { sessionKeys }, undefined);
      await preloadShownChats(
        options,
        shownKeys.flatMap((key) => chats.get(key) ?? []),
      );
    },
  ),
  "sessions.viewers.focused": defineValidatedGatewayHandler(
    "sessions.viewers.focused",
    validateSessionsViewerPresenceFocusedParams,
    async (options) => {
      const { params, client, context, respond } = options;
      const connId = client?.connId?.trim();
      const declarations = context.sessionViewerPresence;
      if (!connId || !declarations) {
        respondError(respond, ErrorCodes.UNAVAILABLE, "session viewer presence unavailable");
        return;
      }
      const cfg = context.getRuntimeConfig();
      const chats = new Map<string, ShownChatTarget>();
      for (const rawKey of params.sessionKeys) {
        const trimmed = rawKey.trim();
        if (!trimmed) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "invalid sessions.viewers.focused params",
          );
          return;
        }
        const requested = resolveRequestedSessionStoreTarget(
          cfg,
          trimmed,
          parseAgentSessionKey(trimmed) ? undefined : params.agentId,
        );
        // A key this connection does not show starts nothing, and the presence stays as it is.
        if (requested.ok) {
          const { agentId, sessionKey } = requested.value;
          const canonicalKey = sessionObserverScopeKey(sessionKey, agentId);
          if (declarations.isViewedBy(connId, canonicalKey)) {
            chats.set(canonicalKey, { agentId, sessionKey, shownKey: canonicalKey });
          }
        }
      }
      respond(true, {}, undefined);
      await preloadShownChats(options, [...chats.values()]);
    },
  ),
  "sessions.newChat.shown": defineValidatedGatewayHandler(
    "sessions.newChat.shown",
    validateSessionsNewChatShownParams,
    async (options) => {
      const { params, client, context, respond } = options;
      const cfg = context.getRuntimeConfig();
      const agentId = resolveConfiguredAgentIdOrRespondError(params.agentId, cfg, respond, client);
      if (!agentId) {
        return;
      }
      respond(true, {}, undefined);
      await preloadShownChats(options, [
        { agentId, model: params.model, agentRuntime: params.agentRuntime },
      ]);
    },
  ),
  "sessions.messages.subscribe": defineValidatedGatewayHandler(
    "sessions.messages.subscribe",
    validateSessionsMessagesSubscribeParams,
    async (options) => {
      const {
        params,
        client,
        context,
        respond,
        sessionMutationAuthorization,
        signal,
        markSessionSubscribePhase: mark,
      } = options;

      const connId = client?.connId?.trim();
      const key = requireSessionKey(params.key, respond);
      if (!key) {
        return;
      }
      if (params.includeApprovals === true && !canSubscribeOperatorApprovals(client)) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          `sessions.messages.subscribe includeApprovals requires a directly authenticated person or a paired device with gateway scope: ${APPROVALS_SCOPE}`,
        );
        return;
      }
      const cfg = context.getRuntimeConfig();
      const requestedAgent = resolveRequestedSessionStoreTarget(cfg, key, params.agentId, "read");
      if (!requestedAgent.ok) {
        respond(false, undefined, requestedAgent.error);
        return;
      }
      const { agentId: requestedAgentId, sessionKey: canonicalKey } = requestedAgent.value;
      const subscriptionKey = resolveSessionSubscriptionKey(canonicalKey, requestedAgentId);
      let read: Awaited<ReturnType<typeof retainSessionScopedRead>>;
      let prepared: PreparedSessionApprovalReplay | undefined;
      try {
        mark?.("retainedReadAdmission");
        sessionMutationAuthorization?.assertCurrent();
        read = await retainSessionScopedRead(options, canonicalKey, requestedAgentId, {
          // Activity and labels may change while approvals load without revoking access.
          allowMetadataChanges: true,
          requireMaterialized:
            readGatewayRequestMutationAuthority(options).sessionScope === "operator.sessions.read",
          // Its creator observes the first turn; delivery still filters every event by visibility.
          allowStartableMain: true,
        });
        options.sessionMutationCommitGuard?.();
        const includeApprovals = Boolean(connId) && params.includeApprovals === true;
        // Provisional observers deliver events while the snapshot is prepared, then roll back on failure.
        const rollback = connId
          ? context.subscribeSessionMessageEvents(connId, subscriptionKey, {
              ...(includeApprovals ? { includeApprovals: true } : {}),
              ...(params.includeLiveToolOutput ? { includeLiveToolOutput: true } : {}),
              provisional: true,
              mode: params.mode,
              subscriptionId: params.subscriptionId,
            })
          : undefined;
        try {
          if (includeApprovals) {
            read?.assertCurrent();
            sessionMutationAuthorization?.assertCurrent();
            mark?.("replayPreparation");
            prepared = await context.listSessionPendingApprovals?.(subscriptionKey, client);
            if (prepared && !prepared.isCurrent()) {
              throw new Error("session approval replay changed during preparation");
            }
          }
          let initialHistory:
            | { ok: true; payload: unknown }
            | { ok: false; error: NonNullable<Parameters<RespondFn>[2]> }
            | undefined;
          if (params.initialHistory) {
            const unavailable = errorShape(
              ErrorCodes.UNAVAILABLE,
              "initial chat history unavailable",
              {
                retryable: true,
              },
            );
            initialHistory = { ok: false, error: unavailable };
            const historyParams = {
              ...params.initialHistory,
              sessionKey: canonicalKey,
              agentId: requestedAgentId,
            };
            try {
              const { handleChatHistoryRequest } = await import("./chat-history-handler.js");
              // The provisional observer covers every event after this snapshot begins.
              await handleChatHistoryRequest({
                ...options,
                method: "chat.startup",
                params: historyParams,
                req: { ...options.req, method: "chat.startup", params: historyParams },
                respond: (ok, payload, error) => {
                  initialHistory = ok
                    ? { ok: true, payload }
                    : { ok: false, error: error ?? unavailable };
                },
              });
            } catch {
              // History failure alone does not reject a still-authorized observer.
              context.logGateway.debug(
                "initial chat history read failed during subscription admission",
              );
            }
          }
          // Retain disclosure authority through history I/O and publish before releasing it.
          read?.assertCurrent();
          sessionMutationAuthorization?.assertCurrent();
          if (includeApprovals) {
            if (!prepared || !prepared.isCurrent()) {
              throw new Error("session approval replay changed during preparation");
            }
            if (signal?.aborted) {
              throw new Error("session approval replay was stopped; subscribe again");
            }
          }
          mark?.("observerCommit");
          rollback?.commit();
          mark?.("response");
          respond(
            true,
            {
              subscribed: Boolean(connId),
              key: canonicalKey,
              agentId: requestedAgentId,
              ...(includeApprovals ? { approvalReplay: prepared?.replay } : {}),
              ...(initialHistory ? { initialHistory } : {}),
            },
            undefined,
          );
        } catch (error) {
          rollback?.();
          if (!includeApprovals) {
            throw error;
          }
          context.logGateway.error(`session approval replay failed: ${String(error)}`);
          respondError(respond, ErrorCodes.UNAVAILABLE, "session approval replay unavailable");
        }
      } catch (error) {
        if (!(error instanceof SessionMutationAuthorizationChangedError)) {
          throw error;
        }
        respond(false, undefined, error.error);
      } finally {
        mark?.("cleanup");
        prepared?.release();
        read?.release();
      }
    },
  ),
  "sessions.messages.unsubscribe": defineValidatedGatewayHandler(
    "sessions.messages.unsubscribe",
    validateSessionsMessagesUnsubscribeParams,
    ({ params, client, context, respond }) => {
      const connId = client?.connId?.trim();
      const key = requireSessionKey(params.key, respond);
      if (!key) {
        return;
      }
      const cfg = context.getRuntimeConfig();
      const requestedAgent = resolveRequestedSessionStoreTarget(cfg, key, params.agentId, "read");
      if (!requestedAgent.ok) {
        respond(false, undefined, requestedAgent.error);
        return;
      }
      const { agentId: requestedAgentId, sessionKey: canonicalKey } = requestedAgent.value;
      const subscriptionKey = resolveSessionSubscriptionKey(canonicalKey, requestedAgentId);
      if (connId) {
        context.unsubscribeSessionMessageEvents(connId, subscriptionKey, params.subscriptionId);
      }
      respond(true, { subscribed: false, key: canonicalKey }, undefined);
    },
  ),
};
