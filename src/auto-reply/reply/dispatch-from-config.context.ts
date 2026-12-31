import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { listAgentIds } from "../../agents/agent-roster.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { readConversationBindingRouteFacts } from "../../channels/conversation-binding-route-facts.js";
import { resolveGroupSessionKey } from "../../config/sessions/group.js";
import { canonicalizeMainSessionAlias } from "../../config/sessions/main-session.js";
import {
  resolveExplicitSessionStorePathForScope,
  resolveSessionStorePathCore,
} from "../../config/sessions/paths.js";
import { loadSessionEntryReadOnly } from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { resolveSessionKey } from "../../config/sessions/session-key.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getSessionBindingService } from "../../infra/outbound/session-binding-service.js";
import { isPluginOwnedSessionBindingRecord } from "../../plugins/conversation-binding-metadata.js";
import {
  isAcpSessionKey,
  isIncognitoSessionKey,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import { classifySessionStateActor } from "../../sessions/session-state-events.js";
import { sessionDeliveryChannel } from "../../utils/delivery-context.read.js";
import {
  isNativeCommandTurn,
  resolveCommandTurnTargetSessionKey,
} from "../command-turn-context.js";
import type { FinalizedMsgContext } from "../templating.js";
import { resolveConversationBindingContextFromMessage } from "./conversation-binding-input.js";
import { DispatchSessionRefreshRequiredError } from "./dispatch-session-refresh-error.js";
import { isSlackDirectRoutedThreadTurn } from "./routed-delivery-thread.js";
import {
  assertPreparedConversationBindingRoute,
  readPreparedConversationBindingRouteCurrent,
} from "./session-conversation-binding.js";
import { resolveAuthorizedSessionResetCommand } from "./session-reset-command.js";

export function shouldLetSlackRoutedThreadBypassBusyReplyOperation(params: {
  activeOperation?: ReplyOperation;
  ctx: FinalizedMsgContext;
  routeThreadId?: string | number;
}): boolean {
  return (
    isSlackDirectRoutedThreadTurn(params.ctx) &&
    params.activeOperation?.routeThreadId !== undefined &&
    params.routeThreadId !== undefined &&
    String(params.activeOperation.routeThreadId) !== String(params.routeThreadId)
  );
}

const routedSessionKeys = new WeakMap<FinalizedMsgContext, string>();

export function selectDispatchSession(
  ctx: FinalizedMsgContext,
  cfg: OpenClawConfig,
): string | undefined {
  const routedSessionKey =
    routedSessionKeys.get(ctx) ??
    normalizeOptionalString(resolveCommandTurnTargetSessionKey(ctx) ?? ctx.SessionKey);
  if (cfg.session?.scope !== "global" || !routedSessionKey) {
    return routedSessionKey;
  }
  routedSessionKeys.set(ctx, routedSessionKey);
  const resolve = (value: string | undefined) => {
    const sessionKey = normalizeOptionalString(value);
    if (!sessionKey) {
      return undefined;
    }
    const agentId = resolveSessionAgentId({
      sessionKey,
      config: cfg,
      fallbackAgentId: ctx.AgentId,
    });
    return {
      agentId,
      sessionKey: canonicalizeMainSessionAlias({
        cfg,
        agentId,
        sessionKey: resolveSessionKey(
          "global",
          { ...ctx, SessionKey: sessionKey },
          cfg.session?.mainKey,
          agentId,
        ),
      }),
    };
  };
  const source = resolve(ctx.SessionKey);
  const target = resolve(ctx.CommandTargetSessionKey);
  if (source) {
    ctx.SessionKey = source.sessionKey;
    ctx.AgentId = source.agentId;
  }
  if (target && target.agentId === (source?.agentId ?? target.agentId)) {
    ctx.CommandTargetSessionKey = target.sessionKey;
    ctx.AgentId = target.agentId;
  }
  return routedSessionKey;
}

export function resolveDispatchSendPolicy(params: {
  cfg: OpenClawConfig;
  ctx: FinalizedMsgContext;
  stored: { sessionKey?: string; entry?: SessionEntry };
  sessionKey?: string;
  channel?: string;
  fallbackChannel?: string;
}) {
  const { cfg, ctx, stored, sessionKey } = params;
  const storedRoute = sessionKey === (stored.sessionKey ?? sessionKey);
  return resolveSendPolicy({
    cfg,
    entry: stored.entry,
    sessionKey,
    channel:
      params.channel ??
      (storedRoute ? sessionDeliveryChannel(stored.entry) : undefined) ??
      params.fallbackChannel ??
      ctx.Surface ??
      ctx.Provider,
    chatType: storedRoute ? stored.entry?.chatType : normalizeChatType(ctx.ChatType),
  });
}

export async function resolveSessionStoreLookup(
  ctx: FinalizedMsgContext,
  cfg: OpenClawConfig,
  assertCurrent?: () => void,
): Promise<{
  agentId?: string;
  sessionKey?: string;
  storePath?: string;
  entry?: SessionEntry;
  store?: Record<string, SessionEntry>;
}> {
  assertCurrent?.();
  const targetSessionKey = resolveCommandTurnTargetSessionKey(ctx);
  const sessionKey = normalizeOptionalString(targetSessionKey ?? ctx.SessionKey);
  if (!sessionKey) {
    return {};
  }
  const agentId = resolveSessionAgentId({ sessionKey, config: cfg, fallbackAgentId: ctx.AgentId });
  const storePath =
    resolveExplicitSessionStorePathForScope({ agentId, sessionKey }) ??
    resolveSessionStorePathCore(cfg.session?.store, { agentId });
  const target = { agentId, sessionKey, storePath };
  try {
    const entry = isIncognitoSessionKey(sessionKey)
      ? loadSessionEntryReadOnly({ ...target, readConsistency: "latest", clone: false })
      : await readSessionEntryReadOnlyInWorker(
          { ...target, readConsistency: "latest", clone: false },
          assertCurrent,
        );
    assertCurrent?.();
    return {
      ...target,
      entry,
      store: entry ? { [sessionKey]: entry } : undefined,
    };
  } catch {
    assertCurrent?.();
    return target;
  }
}

export function resolveBoundAcpDispatchRuntimeOwner(params: {
  ctx: Pick<FinalizedMsgContext, "AgentId" | "SessionKey">;
  cfg: OpenClawConfig;
  sessionKey?: string;
}): string {
  const agentId = resolveSessionAgentId({
    sessionKey: params.sessionKey,
    config: params.cfg,
    fallbackAgentId: params.ctx.AgentId,
  });
  const configured = listAgentIds(params.cfg);
  const rest = parseAgentSessionKey(params.sessionKey)?.rest.toLowerCase();
  const route = readConversationBindingRouteFacts(params.ctx);
  return !configured.includes(agentId) &&
    rest?.startsWith("acp:") &&
    !rest.startsWith("acp:binding:") &&
    route?.kind === "agent" &&
    route.targetSessionKey.trim() === params.sessionKey?.trim() &&
    configured.includes(route.fallbackAgentId)
    ? route.fallbackAgentId
    : agentId;
}

export async function resolveBoundAcpDispatchSessionKey(params: {
  ctx: FinalizedMsgContext;
  cfg: OpenClawConfig;
}): Promise<string | undefined> {
  if (resolveCommandTurnTargetSessionKey(params.ctx)) {
    return undefined;
  }
  const preparedRoute = readConversationBindingRouteFacts(params.ctx);
  const bindingContext =
    preparedRoute?.conversation ??
    resolveConversationBindingContextFromMessage({
      cfg: params.cfg,
      ctx: params.ctx,
    });
  if (!bindingContext) {
    return undefined;
  }

  const readCurrentBinding = () =>
    preparedRoute
      ? readPreparedConversationBindingRouteCurrent(params.ctx)
      : getSessionBindingService().resolveByConversationAsync(bindingContext);
  const binding = await readCurrentBinding();
  assertPreparedConversationBindingRoute(params.ctx, binding);
  const targetSessionKey = normalizeOptionalString(binding?.targetSessionKey);
  if (!binding || !targetSessionKey || !isAcpSessionKey(targetSessionKey)) {
    return undefined;
  }
  if (isPluginOwnedSessionBindingRecord(binding)) {
    return undefined;
  }
  const { bindingId, boundAt, targetSessionKey: boundTargetSessionKey, targetKind } = binding;
  const scope = { ...binding.conversation };
  await getSessionBindingService().touchAsync(bindingId, undefined, scope);
  const currentBinding = await readCurrentBinding();
  assertPreparedConversationBindingRoute(params.ctx, currentBinding);
  if (
    currentBinding &&
    (currentBinding.bindingId !== bindingId ||
      currentBinding.boundAt !== boundAt ||
      currentBinding.targetSessionKey !== boundTargetSessionKey ||
      currentBinding.targetKind !== targetKind ||
      currentBinding.conversation.channel !== scope.channel ||
      currentBinding.conversation.accountId !== scope.accountId)
  ) {
    throw new DispatchSessionRefreshRequiredError(
      new Error("conversation binding changed while recording activity"),
    );
  }
  const currentTargetSessionKey = normalizeOptionalString(currentBinding?.targetSessionKey);
  return currentBinding &&
    currentTargetSessionKey &&
    isAcpSessionKey(currentTargetSessionKey) &&
    !isPluginOwnedSessionBindingRecord(currentBinding)
    ? preparedRoute
      ? normalizeOptionalString(params.ctx.SessionKey)
      : currentTargetSessionKey
    : undefined;
}

export async function resolveDispatchResetAdmission(params: {
  agentId: string;
  cfg: OpenClawConfig;
  ctx: FinalizedMsgContext;
  entry?: SessionEntry;
  hasPluginOwnedBinding: boolean;
  sessionKey?: string;
}): Promise<{
  resetTriggered: boolean;
}> {
  const { ctx, entry } = params;
  const commandTarget = resolveCommandTurnTargetSessionKey(ctx);
  const nativeCommandTarget = isNativeCommandTurn(ctx.CommandTurn) ? commandTarget : undefined;
  const actorType = classifySessionStateActor({
    inputProvenance: ctx.InputProvenance,
  }).actorType;
  let resetTriggered = false;
  if (
    !params.hasPluginOwnedBinding &&
    entry?.pluginOwnerId === undefined &&
    ctx.InboundAccessAuthorized === true &&
    ctx.InboundEventKind !== "room_event" &&
    (nativeCommandTarget === undefined || nativeCommandTarget === params.sessionKey) &&
    actorType === "human"
  ) {
    const normalizedChatType = normalizeChatType(ctx.ChatType);
    const isGroup =
      (normalizedChatType != null && normalizedChatType !== "direct") ||
      Boolean(resolveGroupSessionKey(ctx));
    const { resetCommand } = await resolveAuthorizedSessionResetCommand({
      agentId: params.agentId,
      cfg: params.cfg,
      commandAuthorized: ctx.CommandAuthorized,
      ctx,
      isGroup,
    });
    resetTriggered = resetCommand.matchedResetTriggerLower !== undefined;
  }
  return {
    resetTriggered,
  };
}
