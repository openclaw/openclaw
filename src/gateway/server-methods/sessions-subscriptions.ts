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
import { normalizeThinkLevel } from "../../auto-reply/thinking.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { preloadShownChatModel } from "../chat-open-preload.js";
import { warmShownNewChat } from "../chat-open-warmup.js";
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
  GatewayClient,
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
  shownKey?: string;
  /** The New chat page's choices: its first message's prompt is warmed after the preload. */
  page?: Parameters<typeof warmShownNewChat>[0]["page"];
};

let shownChatRequests = 0;
let newestQueuingRequest = 0;
const hiddenNewChatPages = new WeakSet<GatewayClient>();

async function preloadShownChats(
  options: GatewayRequestHandlerOptions,
  chats: readonly ShownChatTarget[],
): Promise<void> {
  const { client, context, hasCurrentClientAuthority, signal } = options;
  const providers = Object.values(context.getRuntimeConfig().models?.providers ?? {});
  if (chats.length === 0 || !providers.some((provider) => provider?.localService)) {
    return;
  }
  const request = ++shownChatRequests;
  let operator: Awaited<ReturnType<typeof prepareGatewayOperatorRunAuthority>>;
  try {
    operator = await prepareGatewayOperatorRunAuthority({
      client,
      context,
      hasCurrentClientAuthority,
      invocationAuthority: { assertCurrent: () => signal?.throwIfAborted(), signal },
    });
  } catch {
    return;
  }
  try {
    if (request < newestQueuingRequest) {
      return;
    }
    const connId = client?.connId?.trim();
    const isNewChatShown =
      client && connId
        ? () => !hiddenNewChatPages.has(client) && context.isConnectionActive?.(connId) !== false
        : undefined;
    for (const { shownKey, page, ...chat } of chats) {
      const read = chat.sessionKey
        ? await retainSessionScopedRead(options, chat.sessionKey, chat.agentId).catch(() => null)
        : undefined;
      read?.release();
      const isShown = shownKey
        ? () => Boolean(connId && context.sessionViewerPresence?.isViewedBy(connId, shownKey))
        : isNewChatShown;
      if (read === null || request < newestQueuingRequest || (isShown && !isShown())) {
        continue;
      }
      newestQueuingRequest = request;
      void preloadShownChatModel({
        ...chat,
        isShown,
        getConfig: () => context.getRuntimeConfig(),
        operator: operator?.authority,
        signal: context.requestEntryLifetime?.signal,
        callerSignal: signal,
        ...(page && client && !context.localEmbedded
          ? {
              onLoaded: (loaded) =>
                void warmShownNewChat({
                  ...loaded,
                  context,
                  agentId: chat.agentId,
                  client,
                  operator: operator?.authority,
                  page,
                }),
            }
          : {}),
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
      if (params.shown === false) {
        if (client) {
          hiddenNewChatPages.add(client);
        }
        respond(true, {}, undefined);
        return;
      }
      if (client) {
        hiddenNewChatPages.delete(client);
      }
      const cfg = context.getRuntimeConfig();
      const agentId = resolveConfiguredAgentIdOrRespondError(params.agentId, cfg, respond, client);
      if (!agentId) {
        return;
      }
      respond(true, {}, undefined);
      await preloadShownChats(options, [
        {
          agentId,
          model: params.model,
          agentRuntime: params.agentRuntime,
          page: {
            thinkLevel: normalizeThinkLevel(params.thinkingLevel),
            permissionMode: params.permissionMode,
            toolOverrides: params.toolOverrides,
            incognito: params.incognito,
          },
        },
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
          allowMetadataChanges: true,
          requireMaterialized:
            readGatewayRequestMutationAuthority(options).sessionScope === "operator.sessions.read",
          allowStartableMain: true,
        });
        options.sessionMutationCommitGuard?.();
        const includeApprovals = Boolean(connId) && params.includeApprovals === true;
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
              context.logGateway.debug(
                "initial chat history read failed during subscription admission",
              );
            }
          }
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
