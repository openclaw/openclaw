import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  validateSessionsMessagesSubscribeParams,
  validateSessionsMessagesUnsubscribeParams,
  validateSessionsSubscribeParams,
  validateSessionsViewerPresenceSetParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { ChatHistoryParams } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { raceWithTimeout } from "../../../packages/retry/src/index.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { canSubscribeOperatorApprovals } from "../exec-approval-delivery.js";
import { APPROVALS_SCOPE } from "../operator-scopes.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { sessionObserverScopeKey } from "../session-observer-model.js";
import { resolveRequestedSessionStoreTarget } from "../session-store-key.js";
import { resolveSessionSubscriptionKey } from "../session-subscription-keys.js";
import { respondError } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import { retainSessionScopedRead } from "./session-scoped-read.js";
import { sessionsListHandler } from "./sessions-read.js";
import { requireSessionKey } from "./sessions-shared.js";
import type {
  GatewayRequestHandlerOptions,
  GatewayRequestHandlers,
  PreparedSessionApprovalReplay,
} from "./types.js";
import { assertValidParams, defineValidatedGatewayHandler } from "./validation.js";

const INITIAL_HISTORY_TIMEOUT_MS = 2_000;

type InitialHistory = { ok: true; payload: unknown } | { ok: false; error: ErrorShape };

async function readInitialHistory(
  options: Omit<GatewayRequestHandlerOptions, "params">,
  params: ChatHistoryParams,
): Promise<InitialHistory> {
  const unavailable = errorShape(ErrorCodes.UNAVAILABLE, "initial chat history unavailable", {
    retryable: true,
  });
  const fallback = { ok: false, error: unavailable } as const;
  const deadline = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline.signal])
    : deadline.signal;
  try {
    return await raceWithTimeout(
      async () => {
        const { handleChatHistoryRequest } = await import("./chat-history-handler.js");
        signal.throwIfAborted();
        let result: InitialHistory = fallback;
        await handleChatHistoryRequest({
          ...options,
          signal,
          method: "chat.startup",
          params,
          req: { ...options.req, method: "chat.startup", params },
          respond: (ok, payload, error) => {
            result = ok ? { ok: true, payload } : { ok: false, error: error ?? unavailable };
          },
        });
        return result;
      },
      INITIAL_HISTORY_TIMEOUT_MS,
      () => {
        deadline.abort();
        return {
          ok: false as const,
          error: errorShape(
            ErrorCodes.UNAVAILABLE,
            "initial chat history timed out; keep the subscription and retry chat.history",
            {
              retryable: true,
            },
          ),
        };
      },
      { signal: options.signal },
    );
  } catch {
    options.signal?.throwIfAborted();
    options.context.logGateway.debug(
      "initial chat history read failed during subscription admission",
    );
    return fallback;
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
    ({ params, client, context, respond }) => {
      const connId = client?.connId?.trim();
      const declarations = context.sessionViewerPresence;
      if (!connId || !declarations) {
        respondError(respond, ErrorCodes.UNAVAILABLE, "session viewer presence unavailable");
        return;
      }
      const cfg = context.getRuntimeConfig();
      const canonicalKeys: string[] = [];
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
        canonicalKeys.push(
          sessionObserverScopeKey(requested.value.sessionKey, requested.value.agentId),
        );
      }
      const sessionKeys = declarations.replace(connId, canonicalKeys);
      respond(true, { sessionKeys }, undefined);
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
          options.onSessionMessageSubscriptionApplied?.();
          if (includeApprovals) {
            read?.assertCurrent();
            sessionMutationAuthorization?.assertCurrent();
            mark?.("replayPreparation");
            prepared = await context.listSessionPendingApprovals?.(subscriptionKey, client);
            if (prepared && !prepared.isCurrent()) {
              throw new Error("session approval replay changed during preparation");
            }
          }
          let initialHistory: InitialHistory | undefined;
          if (params.initialHistory) {
            mark?.("initialHistory");
            initialHistory = await readInitialHistory(options, {
              ...params.initialHistory,
              sessionKey: canonicalKey,
              agentId: requestedAgentId,
            });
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
    ({ params, client, context, respond, onSessionMessageSubscriptionApplied }) => {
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
      onSessionMessageSubscriptionApplied?.();
      respond(true, { subscribed: false, key: canonicalKey }, undefined);
    },
  ),
};
