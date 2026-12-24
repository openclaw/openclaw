import { normalizeOptionalStringifiedId } from "@openclaw/normalization-core/string-coerce";
import { Type, type Static } from "typebox";
import { GatewayProtocolRequestTimeoutError } from "../../../packages/gateway-client/src/protocol-request.js";
import { getLoadedChannelPlugin } from "../../channels/plugins/registry.js";
import { resolveSessionConversationRef } from "../../channels/plugins/session-conversation.js";
import {
  boundSessionTranscriptSearchSnippet,
  compareSessionTranscriptSearchHits,
} from "../../config/sessions/session-transcript-search-policy.js";
import { sessionSearchTiming } from "../../config/sessions/session-transcript-search-timing.js";
import {
  snippetMatchRanges,
  transcriptSearchPhrases,
  type Phrase,
} from "../../config/sessions/session-transcript-search-tokens.js";
import type { SessionRecoveryTopic } from "../../config/sessions/session-transcript-search.types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { bindSessionRecovery } from "../../gateway/in-process-session-recovery.js";
import { isGatewayTransportError } from "../../gateway/transport-error.js";
import { jsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { renderCreatorReadAudienceRefusal } from "../../plugin-sdk/session-visibility-internal.js";
import {
  isIncognitoSessionKey,
  parseAgentSessionKey,
  parseSessionDeliveryRoute,
  parseThreadSessionSuffix,
} from "../../routing/session-key.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { optionalPositiveIntegerSchema, requesterProfileSchema } from "../schema/typebox.js";
import { getSessionReadInvocationPolicy } from "../session-read-invocation-policy.js";
import {
  describeSessionLinkRule,
  describeSessionsSearchTool,
  SESSION_LINK_RULE_DESCRIPTION,
  SESSIONS_SEARCH_TOOL_DISPLAY_SUMMARY,
} from "../tool-description-presets.js";
import type { AnyAgentTool } from "./common.js";
import {
  jsonResult,
  readPositiveIntegerParam,
  readToolStringParam,
  ToolInputError,
} from "./common.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolOperatorSelection,
  wrapGatewayPersonalToolExecution,
} from "./gateway-caller-context.js";
import {
  callAgentToolGatewayRequest,
  type AgentToolGatewayRequestCaller as GatewayCaller,
} from "./in-process-gateway.js";
import {
  resolveSessionToolTargetAgentId,
  runWithScopedSessionAccess,
} from "./scoped-session-access.js";
import {
  formatSessionToolAccessDenial,
  isSessionToolMainAlias,
  resolveDisplaySessionKey,
  resolveSessionReference,
  resolveSessionToolAccess,
  resolveSessionReadToolContext,
  resolveVisibleSessionReference,
} from "./sessions-helpers.js";

const SESSIONS_SEARCH_DEFAULT_LIMIT = 10;
const SESSIONS_SEARCH_MAX_LIMIT = 25;
const RECOVERY_LIMIT = 5;
const SESSIONS_SEARCH_MAX_QUERY_CHARS = 4096;
const SESSIONS_SEARCH_MAX_BYTES = 32 * 1024;
const SESSIONS_SEARCH_SNIPPET_MAX_CHARS = 300;
export const SESSIONS_SEARCH_NO_MATCH_WARNING =
  "Whether the conversation happened: unknown. This search found no match and cannot see deleted chats. If asked whether it happened, answer “I can't tell from search,” not “no.”";
const SESSIONS_SEARCH_INDEXING_WARNING =
  "Search completeness could not be confirmed; results may be incomplete. Retry sessions_search shortly.";

const log = createSubsystemLogger("agents/sessions-search");

async function measureSessionsSearch<T>(
  callGateway: GatewayCaller,
  run: (gatewayCall: GatewayCaller) => Promise<T>,
): Promise<T> {
  const started = performance.now();
  const timing: NonNullable<ReturnType<typeof sessionSearchTiming.getStore>> = {};
  let searchMs = 0;
  const measuredCall: GatewayCaller = async (request) => {
    const before = performance.now();
    try {
      return await callGateway(request);
    } finally {
      const elapsed = performance.now() - before;
      if (request.method === "sessions.search") {
        searchMs += elapsed;
      }
    }
  };
  try {
    return await sessionSearchTiming.run(timing, run, measuredCall);
  } finally {
    const elapsedMs = performance.now() - started;
    if (elapsedMs >= 5_000) {
      try {
        log.warn("slow sessions search", {
          elapsedMs: Math.round(elapsedMs),
          searchMs: Math.round(searchMs),
          visibilityMs: Math.round(timing.visibilityMs ?? 0),
          admissionMs: Math.round(timing.admissionMs ?? 0),
          workerMs: Math.round(timing.workerMs ?? 0),
          indexStatusMs: Math.round(timing.indexStatusMs ?? 0),
        });
      } catch {}
    }
  }
}

const SessionsSearchToolSchema = Type.Object({
  user: requesterProfileSchema({ defaultToTurnOwner: true }),
  query: Type.String({
    minLength: 1,
    maxLength: SESSIONS_SEARCH_MAX_QUERY_CHARS,
    description: "Required non-empty keywords to match in past user and assistant text.",
  }),
  sessionKey: Type.Optional(Type.String()),
  recoverCurrent: Type.Optional(
    Type.Boolean({
      description: `Find verified user snippets in the current topic. Omit sessionKey. At most ${RECOVERY_LIMIT} hits; never falls back to other chats.`,
    }),
  ),
  limit: optionalPositiveIntegerSchema({
    maximum: SESSIONS_SEARCH_MAX_LIMIT,
    description: `Maximum search results: ${SESSIONS_SEARCH_MAX_LIMIT}. Defaults to ${SESSIONS_SEARCH_DEFAULT_LIMIT}.`,
  }),
});

const SessionsSearchHitSchema = Type.Object(
  {
    sessionKey: Type.String(),
    timestamp: Type.Number(),
    role: Type.Union([Type.Literal("assistant"), Type.Literal("user")]),
    snippet: Type.String(),
    score: Type.Number(),
    sessionId: Type.Optional(Type.String()),
    messageId: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

const SessionsSearchOutputSchema = Type.Union([
  Type.Object(
    {
      results: Type.Array(SessionsSearchHitSchema),
      sessionLinkRule: Type.Optional(Type.String({ description: SESSION_LINK_RULE_DESCRIPTION })),
      indexing: Type.Optional(Type.Literal(true)),
      archivedTranscriptsExcluded: Type.Optional(Type.Integer({ minimum: 1 })),
      warning: Type.Optional(Type.String()),
      truncated: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      status: Type.Union([Type.Literal("error"), Type.Literal("forbidden")]),
      error: Type.String(),
    },
    { additionalProperties: false },
  ),
]);

type SanitizedSearchHit = Static<typeof SessionsSearchHitSchema>;
type GatewaySearchHit = Partial<Record<keyof SanitizedSearchHit, unknown>>;

function sanitizeHit(params: {
  alias: string;
  hit: GatewaySearchHit;
  mainKey: string;
}): SanitizedSearchHit | undefined {
  const { hit } = params;
  if (
    typeof hit.sessionKey !== "string" ||
    (hit.role !== "user" && hit.role !== "assistant") ||
    typeof hit.timestamp !== "number" ||
    typeof hit.snippet !== "string" ||
    typeof hit.score !== "number"
  ) {
    return undefined;
  }
  return {
    sessionKey: resolveDisplaySessionKey({
      key: hit.sessionKey,
      alias: params.alias,
      mainKey: params.mainKey,
    }),
    timestamp: hit.timestamp,
    role: hit.role,
    snippet: hit.snippet,
    score: hit.score,
    ...(typeof hit.sessionId === "string" ? { sessionId: hit.sessionId } : {}),
    ...(typeof hit.messageId === "string" ? { messageId: hit.messageId } : {}),
  };
}

function capSearchHits(
  items: SanitizedSearchHit[],
  query: string,
): {
  items: SanitizedSearchHit[];
  truncated: boolean;
} {
  const selected: SanitizedSearchHit[] = [];
  let bytes = 2;
  let phrases: Phrase[] | undefined;
  for (const item of items) {
    if (item.snippet.length > SESSIONS_SEARCH_SNIPPET_MAX_CHARS) {
      phrases ??= transcriptSearchPhrases(query);
      item.snippet = boundSessionTranscriptSearchSnippet(
        item.snippet,
        { ranges: snippetMatchRanges(item.snippet, phrases) },
        undefined,
        SESSIONS_SEARCH_SNIPPET_MAX_CHARS,
      ).snippet;
    }
    const itemBytes = jsonUtf8Bytes(item);
    const separatorBytes = selected.length > 0 ? 1 : 0;
    if (bytes + separatorBytes + itemBytes > SESSIONS_SEARCH_MAX_BYTES) {
      return { items: selected, truncated: true };
    }
    selected.push(item);
    bytes += separatorBytes + itemBytes;
  }
  return { items: selected, truncated: false };
}

function resolveRecoveryTopic(
  key: string,
  bound: string | number | undefined,
  caller: ReturnType<typeof getGatewayToolCallerIdentity>,
): SessionRecoveryTopic | undefined {
  const current = caller?.requesterOrigin;
  const selection = resolveGatewayToolOperatorSelection();
  const origin = selection.requesterOrigin;
  const entry = caller?.userTurnEntryId;
  const currentEntryId = typeof entry === "function" ? entry() : entry;
  if (
    !currentEntryId?.trim() ||
    current?.sessionKey !== key ||
    origin?.sessionKey !== key ||
    !origin.messageProvider ||
    !origin.accountId ||
    !origin.chatType ||
    !origin.conversationId
  ) {
    return undefined;
  }
  const { messageProvider, accountId, chatType, conversationId } = origin;
  const messageThreadId = normalizeOptionalStringifiedId(origin.messageThreadId);
  if (
    (origin !== current &&
      (!selection.operatorAuthority ||
        origin.operatorProfileId !== selection.operatorAuthority.profileId ||
        current.messageProvider !== messageProvider ||
        current.accountId !== accountId ||
        current.chatType !== chatType ||
        current.conversationId !== conversationId ||
        current.groupSpace !== origin.groupSpace ||
        normalizeOptionalStringifiedId(current.messageThreadId) !== messageThreadId)) ||
    (bound != null && normalizeOptionalStringifiedId(bound) !== messageThreadId) ||
    (origin.messageThreadId != null && !messageThreadId)
  ) {
    return undefined;
  }
  const plugin = getLoadedChannelPlugin(messageProvider);
  if (!plugin) {
    return undefined;
  }
  const messageAddressed = plugin.threading?.threadAddressing === "message";
  const topic = {
    currentEntryId,
    sessionKey: key,
    messageProvider,
    accountId,
    chatType,
    conversationId,
    messageThreadId,
    groupSpace: origin.groupSpace ?? undefined,
  };
  const suffix = parseThreadSessionSuffix(key);
  const delivery = parseSessionDeliveryRoute(key);
  if (
    delivery &&
    (delivery.channel !== messageProvider ||
      (delivery.accountId && delivery.accountId !== accountId))
  ) {
    return undefined;
  }
  if (chatType === "direct") {
    const exactPeer = delivery?.peerKind === "direct" && delivery.peerId === conversationId;
    if (!messageThreadId) {
      return !messageAddressed && !suffix.threadId && exactPeer && delivery.accountId === accountId
        ? topic
        : undefined;
    }
    if (suffix.threadId === `${conversationId}:${messageThreadId}` && (!delivery || exactPeer)) {
      const inbound = plugin.messaging?.resolveInboundConversation?.({
        conversationId,
        threadId: messageThreadId,
        isGroup: false,
      });
      return inbound?.parentConversationId === conversationId &&
        inbound.conversationId &&
        inbound.conversationId !== conversationId
        ? topic
        : undefined;
    }
    return delivery?.peerKind === "direct" && suffix.threadId === messageThreadId
      ? topic
      : undefined;
  }
  const route = resolveSessionConversationRef(key, { bundledFallback: false });
  if (!route || route.channel !== messageProvider) {
    return undefined;
  }
  const fold = (id: string) =>
    plugin.messaging?.targetIdComparison === "lowercase" ? id.toLowerCase() : id;
  const room = fold(route.baseConversationId);
  const workspaceRoom =
    origin.groupSpace && fold(`team:${origin.groupSpace}:channel:${conversationId}`);
  if (room !== fold(conversationId) && room !== workspaceRoom) {
    return undefined;
  }
  const routedThread = route.threadId ?? suffix.threadId;
  if (routedThread) {
    return routedThread === messageThreadId ? topic : undefined;
  }
  if (messageAddressed) {
    return { ...topic, verifyRoot: true };
  }
  if (!messageThreadId) {
    return topic;
  }
  const addressed = plugin.threading?.isThreadAddressedByTarget;
  if (addressed) {
    const to = plugin.messaging?.resolveSessionTarget?.({ kind: route.kind, id: route.id });
    return to && addressed({ to, threadId: messageThreadId }) ? topic : undefined;
  }
  return bound != null ? topic : undefined;
}

export function createSessionsSearchTool(opts?: {
  agentThreadId?: string | number;
  agentId?: string;
  agentSessionKey?: string;
  sessionReadScopeKey?: string;
  sessionReadAgentOnly?: boolean;
  sandboxed?: boolean;
  config?: OpenClawConfig;
  callGateway?: GatewayCaller;
  sessionLinkBase?: string;
}): AnyAgentTool {
  const callGateway = opts?.callGateway ?? callAgentToolGatewayRequest;
  return {
    label: "Sessions Search",
    name: "sessions_search",
    displaySummary: SESSIONS_SEARCH_TOOL_DISPLAY_SUMMARY,
    description: describeSessionsSearchTool({ sessionLinkBase: opts?.sessionLinkBase }),
    parameters: SessionsSearchToolSchema,
    outputSchema: SessionsSearchOutputSchema,
    execute: wrapGatewayPersonalToolExecution(async (_toolCallId, args) =>
      measureSessionsSearch(callGateway, async (gatewayCall) => {
        if (opts?.sessionReadAgentOnly) {
          return jsonResult({
            status: "forbidden",
            error: "Use sessions_list and sessions_history for this agent-scoped run.",
          });
        }
        const params = args as Record<string, unknown>;
        const query = readToolStringParam(params, "query") ?? "";
        if (!query) {
          throw new ToolInputError(
            "query must not be empty; retry with non-empty keywords to match in past session text",
          );
        }
        if (query.length > SESSIONS_SEARCH_MAX_QUERY_CHARS) {
          throw new ToolInputError(
            `query must not exceed ${SESSIONS_SEARCH_MAX_QUERY_CHARS} characters`,
          );
        }
        if (params.recoverCurrent !== undefined && typeof params.recoverCurrent !== "boolean") {
          throw new ToolInputError("recoverCurrent must be a boolean");
        }
        const recoverCurrent = params.recoverCurrent === true;
        const inputKey = readToolStringParam(params, "sessionKey");
        const {
          cfg,
          mainKey,
          alias,
          effectiveRequesterKey,
          mainSessionKey,
          restrictToSpawned,
          sessionVisibility: visibility,
          a2aPolicy,
          creatorReads,
        } = await resolveSessionReadToolContext(opts, gatewayCall);
        let recoveryTopic: SessionRecoveryTopic | undefined;
        if (recoverCurrent) {
          if (inputKey && inputKey !== "current") {
            throw new ToolInputError("Omit sessionKey when using recoverCurrent");
          }
          const key = opts?.agentSessionKey?.trim();
          const parsed = parseAgentSessionKey(key);
          const caller = getGatewayToolCallerIdentity();
          const inherited = getSessionReadInvocationPolicy();
          recoveryTopic =
            key && parsed ? resolveRecoveryTopic(key, opts?.agentThreadId, caller) : undefined;
          if (
            !key ||
            !parsed ||
            parsed.rest === "unknown" ||
            isSessionToolMainAlias(parsed.rest, { mainKey, alias }) ||
            isIncognitoSessionKey(key) ||
            (opts?.agentId && opts.agentId !== parsed.agentId) ||
            caller?.sessionKey !== key ||
            caller.agentId !== parsed.agentId ||
            !recoveryTopic ||
            (opts?.sessionReadScopeKey !== undefined && opts.sessionReadScopeKey !== key) ||
            inherited?.sessionReadAgentOnly ||
            (inherited?.sessionReadScopeKey !== undefined && inherited.sessionReadScopeKey !== key)
          ) {
            return jsonResult({
              status: "forbidden",
              error:
                "Cannot establish the current conversation for recovery. Ask for the missing detail.",
            });
          }
        }
        const requestedLimit =
          readPositiveIntegerParam(params, "limit", {
            max: SESSIONS_SEARCH_MAX_LIMIT,
          }) ?? SESSIONS_SEARCH_DEFAULT_LIMIT;
        const limit = recoverCurrent ? Math.min(requestedLimit, RECOVERY_LIMIT) : requestedLimit;
        const requestedSessionKey = recoverCurrent
          ? "current"
          : inputKey ||
            opts?.sessionReadScopeKey ||
            (visibility === "self" ? "current" : undefined);
        const requesterAgentId = resolveSessionAgentId({
          sessionKey: effectiveRequesterKey,
          config: cfg,
          agentId: opts?.agentId,
        });

        let sessionTarget:
          | {
              agentId: string;
              key: string;
              requesterOwned: boolean;
              expectedSessionId?: string;
            }
          | undefined;
        if (requestedSessionKey) {
          const normalizedRequestedKey = requestedSessionKey.trim();
          const semanticTargetAgentId =
            normalizedRequestedKey === "current"
              ? requesterAgentId
              : isSessionToolMainAlias(normalizedRequestedKey, { mainKey, alias }) ||
                  Boolean(parseAgentSessionKey(normalizedRequestedKey))
                ? resolveSessionToolTargetAgentId({
                    cfg,
                    targetSessionKey: normalizedRequestedKey,
                    requesterAgentId,
                  })
                : undefined;
          const resolved = await resolveSessionReference({
            action: "search",
            sessionKey: requestedSessionKey,
            keyAgentId: semanticTargetAgentId ?? requesterAgentId,
            alias,
            mainKey,
            requesterInternalKey: effectiveRequesterKey,
            restrictToSpawned,
            callGateway: gatewayCall,
          });
          if (!resolved.ok) {
            return jsonResult({ status: resolved.status, error: resolved.error });
          }
          const visible = await resolveVisibleSessionReference({
            action: "search",
            resolvedSession: resolved,
            requesterSessionKey: effectiveRequesterKey,
            requesterAgentId,
            restrictToSpawned,
            visibilitySessionKey: requestedSessionKey,
            callGateway: gatewayCall,
          });
          if (!visible.ok) {
            return jsonResult({ status: visible.status, error: visible.error });
          }
          sessionTarget = {
            key: visible.key,
            agentId: resolveSessionToolTargetAgentId({
              cfg,
              targetSessionKey: visible.key,
              resolvedAgentId: visible.agentId ?? semanticTargetAgentId,
              requesterAgentId,
            }),
            requesterOwned: visible.requesterOwned,
          };
        }

        if (sessionTarget) {
          const { agentId, key, requesterOwned } = sessionTarget;
          const authorizationTargetSessionKey =
            agentId !== requesterAgentId && !parseAgentSessionKey(key)
              ? `agent:${agentId}:${key}`
              : key;
          const access = await resolveSessionToolAccess({
            action: "history",
            displayAction: "search",
            requesterAgentId,
            requesterSessionKey: effectiveRequesterKey,
            sessionReadScopeKey: opts?.sessionReadScopeKey ? effectiveRequesterKey : undefined,
            mainSessionKey,
            authorizationTargetSessionKey,
            targetAgentId: agentId,
            targetSessionKey: key,
            requesterOwned,
            visibility,
            a2aPolicy,
            creatorReads,
            callGateway: gatewayCall,
          });
          if (!access.allowed) {
            return jsonResult({
              status: access.status,
              error: formatSessionToolAccessDenial(access, {
                action: "search",
                targetSessionKey: key,
              }),
            });
          }
          if (access.expectedSessionId) {
            sessionTarget.expectedSessionId = access.expectedSessionId;
          }
        }
        if (
          recoveryTopic &&
          (sessionTarget?.key !== recoveryTopic.sessionKey ||
            sessionTarget.agentId !== requesterAgentId)
        ) {
          return jsonResult({
            status: "forbidden",
            error: "Cannot verify the current conversation. Ask for the missing detail.",
          });
        }
        const runSearch = () =>
          gatewayCall<{
            results?: GatewaySearchHit[];
            indexing?: boolean;
            archivedTranscriptsExcluded?: number;
            truncated?: boolean;
          }>({
            method: "sessions.search",
            timeoutMs: 90_000,
            params: recoveryTopic
              ? bindSessionRecovery({ query, limit, agentId: requesterAgentId }, recoveryTopic)
              : {
                  query,
                  limit: SESSIONS_SEARCH_MAX_LIMIT,
                  ...(sessionTarget
                    ? {
                        agentId: sessionTarget.agentId,
                        sessionKeys: [sessionTarget.key],
                      }
                    : {
                        recall: {
                          requesterAgentId,
                          requesterSessionKey: effectiveRequesterKey,
                          visibility,
                          mainSessionKey,
                          restrictToSpawned,
                          agentToAgent: {
                            enabled: a2aPolicy.enabled,
                            allow: cfg.tools?.agentToAgent?.allow,
                          },
                          ...(opts?.sandboxed ? { sandboxed: true } : {}),
                        },
                      }),
                },
          });
        let result: Awaited<ReturnType<typeof runSearch>>;
        try {
          result = sessionTarget?.expectedSessionId
            ? await runWithScopedSessionAccess({
                cfg,
                agentId: sessionTarget.agentId,
                expectedSessionId: sessionTarget.expectedSessionId,
                targetSessionKey: sessionTarget.key,
                run: runSearch,
              })
            : await runSearch();
        } catch (error) {
          if (
            error instanceof GatewayProtocolRequestTimeoutError ||
            (isGatewayTransportError(error) &&
              error.kind === "timeout" &&
              error.requestDispatched === true)
          ) {
            throw new Error(
              recoverCurrent
                ? "Chat history search timed out. Retry sessions_search with recoverCurrent: true and more specific keywords. Do not broaden the search."
                : "Chat history search timed out. Retry sessions_search with a sessionKey to search one session or more specific query keywords. A timeout does not mean that no matching conversation exists.",
              { cause: error },
            );
          }
          throw error;
        }
        const indexing = result.indexing === true;
        const archivedTranscriptsExcluded = result.archivedTranscriptsExcluded ?? 0;
        const backendTruncated = result.truncated === true;
        const visibleHits: SanitizedSearchHit[] = [];
        for (const hit of Array.isArray(result.results) ? result.results : []) {
          if (typeof hit.sessionKey !== "string" || isIncognitoSessionKey(hit.sessionKey)) {
            continue;
          }
          if (sessionTarget && hit.sessionKey !== sessionTarget.key) {
            const parsed = parseAgentSessionKey(hit.sessionKey);
            if (
              parseAgentSessionKey(sessionTarget.key) ||
              parsed?.agentId !== sessionTarget.agentId ||
              parsed.rest !== sessionTarget.key.trim()
            ) {
              continue;
            }
          }
          const sanitized = sanitizeHit({
            alias,
            mainKey,
            hit: sessionTarget ? { ...hit, sessionKey: sessionTarget.key } : hit,
          });
          if (sanitized) {
            if (recoverCurrent) {
              if (sanitized.role !== "user") {
                continue;
              }
              delete sanitized.messageId;
              delete sanitized.sessionId;
            }
            visibleHits.push(sanitized);
          }
        }
        visibleHits.sort(compareSessionTranscriptSearchHits);
        const limited = visibleHits.slice(0, limit);
        const capped = capSearchHits(limited, query);
        const requesterDisplayKey = resolveDisplaySessionKey({
          key: effectiveRequesterKey,
          alias,
          mainKey,
        });
        const requesterIsMain =
          requesterDisplayKey === "main" || effectiveRequesterKey === mainSessionKey;
        const warnings = [
          indexing ? SESSIONS_SEARCH_INDEXING_WARNING : undefined,
          visibleHits.length === 0 ? SESSIONS_SEARCH_NO_MATCH_WARNING : undefined,
          archivedTranscriptsExcluded > 0
            ? `Search excludes ${archivedTranscriptsExcluded} archived chats. Restore a chat to include it in search.`
            : undefined,
          !sessionTarget &&
          capped.items.length > 0 &&
          visibleHits.every(({ sessionKey }) =>
            requesterIsMain
              ? sessionKey === "main" || sessionKey === mainSessionKey
              : sessionKey === requesterDisplayKey,
          )
            ? "These matches are all from the current session. They don't rule out earlier work. To find another session, retry with distinctive topic words instead of the whole question, or use sessions_list and sessions_history if available."
            : undefined,
          !sessionTarget && creatorReads?.privateAudience === false
            ? renderCreatorReadAudienceRefusal("search")
            : undefined,
        ].filter(Boolean);
        return jsonResult({
          results: capped.items,
          ...(opts?.sessionLinkBase
            ? { sessionLinkRule: describeSessionLinkRule(opts.sessionLinkBase) }
            : {}),
          ...(indexing ? { indexing: true } : {}),
          ...(archivedTranscriptsExcluded > 0 ? { archivedTranscriptsExcluded } : {}),
          ...(warnings.length ? { warning: warnings.join(" ") } : {}),
          ...(backendTruncated || visibleHits.length > limit || capped.truncated
            ? { truncated: true }
            : {}),
        });
      }),
    ),
  };
}
