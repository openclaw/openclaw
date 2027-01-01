import {
  resolveAcpSessionCwd,
  resolveAcpThreadSessionDetailLines,
} from "@openclaw/acp-core/runtime/session-identifiers";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveChannelDefaultBindingPlacement } from "../../../channels/conversation-resolution.js";
import { getChannelPlugin, normalizeChannelId } from "../../../channels/plugins/index.js";
import {
  resolveThreadBindingIntroText,
  resolveThreadBindingThreadName,
} from "../../../channels/thread-bindings-messages.js";
import {
  formatThreadBindingDisabledError,
  formatThreadBindingSpawnDisabledError,
  resolveThreadBindingIdleTimeoutMsForChannel,
  resolveThreadBindingMaxAgeMsForChannel,
  resolveThreadBindingSpawnPolicy,
} from "../../../channels/thread-bindings-policy.js";
import type { SessionAcpMeta } from "../../../config/sessions/types.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import {
  expectedCurrentSessionBinding,
  type CurrentSessionBindingExpectation,
} from "../../../infra/outbound/session-binding-native-selection.js";
import { normalizeConversationRef } from "../../../infra/outbound/session-binding-normalization.js";
import {
  getSessionBindingService,
  type SessionBindingPlacement,
  type SessionBindingRecord,
} from "../../../infra/outbound/session-binding-service.js";
import type {
  ConversationRef,
  SessionBindingBindInput,
} from "../../../infra/outbound/session-binding.types.js";
import type { ReplyPayload } from "../../types.js";
import { isPrivateDmRoute } from "../commands-private.js";
import type { HandleCommandsParams } from "../commands-types.js";
import { resolveAcpCommandBindingContext } from "./context.js";

export async function resolveBoundReplyPayload(params: {
  binding: SessionBindingRecord;
  placement: "current" | "child";
}): Promise<Pick<ReplyPayload, "channelData" | "delivery" | "presentation"> | undefined> {
  const channelId = normalizeChannelId(params.binding.conversation.channel);
  if (!channelId) {
    return undefined;
  }
  const buildPayload = getChannelPlugin(channelId)?.conversationBindings?.buildBoundReplyPayload;
  if (!buildPayload) {
    return undefined;
  }
  const resolved = await buildPayload({
    operation: "acp-spawn",
    placement: params.placement,
    conversation: params.binding.conversation,
  });
  return resolved ?? undefined;
}

export type SpawnedAcpSessionBinding = {
  binding: SessionBindingRecord;
  placement: SessionBindingPlacement;
  labelNoun: string;
};

type SpawnedAcpSessionBindingMode = "conversation" | "thread-here" | "thread-auto";

type SpawnedAcpSessionBindingTarget = {
  channel: string;
  currentConversation: boolean;
  policy: ReturnType<typeof resolveThreadBindingSpawnPolicy>;
  placement: SessionBindingPlacement;
  conversation: ConversationRef;
  labelNoun: string;
  senderId: string;
  existingBinding: SessionBindingRecord | null | undefined;
};

export async function resolveSpawnedAcpSessionBindingTarget(params: {
  commandParams: HandleCommandsParams;
  mode: SpawnedAcpSessionBindingMode;
}): Promise<{ ok: true; target: SpawnedAcpSessionBindingTarget } | { ok: false; error: string }> {
  const { commandParams } = params;
  const currentConversation = params.mode === "conversation";
  const bindingContext = resolveAcpCommandBindingContext(commandParams);
  const { channel, accountId, conversationId, threadId } = bindingContext;
  if (!channel) {
    return {
      ok: false,
      error: `ACP ${currentConversation ? "current-conversation" : "thread"} binding requires a channel context.`,
    };
  }

  const policy = resolveThreadBindingSpawnPolicy({
    cfg: commandParams.cfg,
    channel,
    accountId,
    kind: "acp",
  });
  if (!policy.enabled) {
    return {
      ok: false,
      error: formatThreadBindingDisabledError({ ...policy, kind: "acp" }),
    };
  }
  if (!currentConversation && !policy.spawnEnabled) {
    return {
      ok: false,
      error: formatThreadBindingSpawnDisabledError({ ...policy, kind: "acp" }),
    };
  }

  const bindingService = getSessionBindingService();
  const capabilities = bindingService.getCapabilities({
    channel: policy.channel,
    accountId: policy.accountId,
  });
  const bindingLabel = currentConversation ? "Conversation" : "Thread";
  if (!capabilities.adapterAvailable || !capabilities.bindSupported) {
    return {
      ok: false,
      error: `${bindingLabel} bindings are unavailable for ${channel}.`,
    };
  }
  const defaultPlacement = currentConversation
    ? "current"
    : (resolveChannelDefaultBindingPlacement(channel) ?? "current");
  if (params.mode === "thread-here") {
    const hasRequiredContext = defaultPlacement === "child" ? threadId : conversationId;
    if (!hasRequiredContext) {
      return {
        ok: false,
        error: `--thread here requires running /acp spawn inside an active ${channel} thread/conversation.`,
      };
    }
  }
  const placement = currentConversation || threadId ? "current" : defaultPlacement;
  if (!capabilities.placements.includes(placement)) {
    return {
      ok: false,
      error: `${bindingLabel} bindings do not support ${placement} placement for ${channel}.`,
    };
  }
  if (!conversationId) {
    return {
      ok: false,
      error: currentConversation
        ? `--bind here requires running /acp spawn inside an active ${channel} conversation.`
        : `Could not resolve a ${channel} conversation for ACP thread spawn.`,
    };
  }

  const senderId = normalizeOptionalString(commandParams.command.senderId) ?? "";
  const conversationRef = normalizeConversationRef({
    channel: policy.channel,
    accountId: policy.accountId,
    conversationId,
    parentConversationId: bindingContext.parentConversationId,
  });
  const labelNoun =
    placement === "child" || (threadId && conversationId === threadId) ? "thread" : "conversation";
  let existingBinding: SessionBindingRecord | null | undefined;
  if (placement === "current") {
    existingBinding = await bindingService.resolveByConversationAsync(conversationRef);
    const boundBy = normalizeOptionalString(existingBinding?.metadata?.boundBy) ?? "";
    if (existingBinding && boundBy && boundBy !== "system" && senderId && senderId !== boundBy) {
      return { ok: false, error: `Only ${boundBy} can rebind this ${labelNoun}.` };
    }
    if (isPrivateDmRoute(existingBinding)) {
      return {
        ok: false,
        error: "This DM is in a private session. Send /private off first, then try again.",
      };
    }
  }

  return {
    ok: true,
    target: {
      channel,
      currentConversation,
      policy,
      placement,
      conversation: conversationRef,
      labelNoun,
      senderId,
      existingBinding,
    },
  };
}

export async function bindSpawnedAcpSession(params: {
  commandParams: HandleCommandsParams;
  sessionKey: string;
  agentId: string;
  label?: string;
  mode: SpawnedAcpSessionBindingMode;
  sessionMeta?: SessionAcpMeta;
}): Promise<{ ok: true; bound: SpawnedAcpSessionBinding } | { ok: false; error: string }> {
  const { commandParams } = params;
  const resolved = await resolveSpawnedAcpSessionBindingTarget(params);
  if (!resolved.ok) {
    return resolved;
  }
  const { target } = resolved;
  const { channel, currentConversation, policy, placement, labelNoun, senderId } = target;
  try {
    const label = params.label || params.agentId;
    const lifecycleScope = {
      cfg: commandParams.cfg,
      channel: policy.channel,
      accountId: policy.accountId,
    };
    const bindingInput: SessionBindingBindInput & CurrentSessionBindingExpectation = {
      [expectedCurrentSessionBinding]: target.existingBinding,
      targetSessionKey: params.sessionKey,
      targetKind: "session",
      conversation: target.conversation,
      placement,
      metadata: {
        threadName: resolveThreadBindingThreadName({ agentId: params.agentId, label }),
        agentId: params.agentId,
        label,
        boundBy: senderId || "unknown",
        introText: resolveThreadBindingIntroText({
          agentId: params.agentId,
          label,
          idleTimeoutMs: resolveThreadBindingIdleTimeoutMsForChannel(lifecycleScope),
          maxAgeMs: resolveThreadBindingMaxAgeMsForChannel(lifecycleScope),
          sessionCwd: resolveAcpSessionCwd(params.sessionMeta),
          sessionDetails: resolveAcpThreadSessionDetailLines(params.sessionMeta),
        }),
      },
    };
    const binding = await getSessionBindingService().bind(bindingInput);
    return { ok: true, bound: { binding, placement, labelNoun } };
  } catch (error) {
    return {
      ok: false,
      error:
        formatErrorMessage(error) ||
        (currentConversation
          ? `Failed to bind the current ${channel} conversation to the new ACP session.`
          : `Failed to bind a ${channel} thread/conversation to the new ACP session.`),
    };
  }
}
