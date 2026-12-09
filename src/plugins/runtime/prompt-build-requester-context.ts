import { AsyncLocalStorage } from "node:async_hooks";
import { isToolPolicyMessageProvider } from "../../agents/agent-tools.message-provider-policy.js";
import { captureRequesterOrigin, type RequesterOrigin } from "../../agents/requester-origin.js";
import { normalizeChatType, type ChatType } from "../../channels/chat-type.js";
import type { GroupToolPolicyConfig } from "../../config/types.tools.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { normalizeMessageChannel } from "../../utils/message-channel-core.js";

type PluginPromptBuildRequesterFields = {
  requesterOrigin?: RequesterOrigin;
  conversationId?: string | null;
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
  operatorProfileId?: string;
  conversationToolPolicy?: GroupToolPolicyConfig;
};

export type PluginPromptBuildRequesterContext = Readonly<
  PluginPromptBuildRequesterFields & {
    chatType?: ChatType;
    messageProvider?: string;
    agentAccountId?: string;
  }
>;

export type PluginPromptBuildRequesterCaptureInput = PluginPromptBuildRequesterFields & {
  chatType?: string;
  sessionKey?: string | null;
  messageProvider?: string | null;
  messageChannel?: string | null;
  agentAccountId?: string | null;
  messageThreadId?: string | number | null;
};

type PluginPromptBuildRequesterScope = {
  active: boolean;
  requester: PluginPromptBuildRequesterContext;
};

const PROMPT_BUILD_ATTEMPT_REQUESTER_SCOPE_KEY: unique symbol = Symbol.for(
  "openclaw.pluginPromptBuildAttemptRequesterScope",
);
const PROMPT_BUILD_REQUESTER_SCOPE_KEY: unique symbol = Symbol.for(
  "openclaw.pluginPromptBuildRequesterScope",
);

const attemptRequesterScope = resolveGlobalSingleton<
  AsyncLocalStorage<PluginPromptBuildRequesterContext | undefined>
>(
  PROMPT_BUILD_ATTEMPT_REQUESTER_SCOPE_KEY,
  () => new AsyncLocalStorage<PluginPromptBuildRequesterContext | undefined>(),
);

const hookRequesterScope = resolveGlobalSingleton<
  AsyncLocalStorage<PluginPromptBuildRequesterScope | undefined>
>(
  PROMPT_BUILD_REQUESTER_SCOPE_KEY,
  () => new AsyncLocalStorage<PluginPromptBuildRequesterScope | undefined>(),
);

export function capturePluginPromptBuildRequesterContext(
  params: PluginPromptBuildRequesterCaptureInput,
): PluginPromptBuildRequesterContext {
  const requesterOrigin = captureRequesterOrigin({
    ...params,
    sessionKey: params.sessionKey ?? undefined,
  });
  const source = requesterOrigin ?? params;
  const rawMessageProvider = params.messageProvider ?? undefined;
  const messageProvider = isToolPolicyMessageProvider(rawMessageProvider)
    ? normalizeMessageChannel(rawMessageProvider)
    : requesterOrigin
      ? (requesterOrigin.messageProvider ?? undefined)
      : normalizeMessageChannel(params.messageProvider ?? params.messageChannel);
  return Object.freeze({
    requesterOrigin,
    messageProvider,
    agentAccountId:
      (requesterOrigin ? requesterOrigin.accountId : params.agentAccountId) ?? undefined,
    chatType: normalizeChatType(source.chatType),
    conversationId: source.conversationId,
    groupId: source.groupId,
    groupChannel: source.groupChannel,
    groupSpace: source.groupSpace,
    senderId: source.senderId,
    senderName: source.senderName,
    senderUsername: source.senderUsername,
    senderE164: source.senderE164,
    operatorProfileId: source.operatorProfileId,
    conversationToolPolicy: params.conversationToolPolicy,
  });
}

export function withPluginPromptBuildAttemptRequesterContext<T>(
  requester: PluginPromptBuildRequesterContext,
  run: () => T,
): T {
  return attemptRequesterScope.run(requester, run);
}

export function readAmbientPluginPromptBuildAttemptRequesterContext():
  | PluginPromptBuildRequesterContext
  | undefined {
  return attemptRequesterScope.getStore();
}

export async function withPluginPromptBuildRequesterContext<T>(
  requester: PluginPromptBuildRequesterContext,
  run: () => Promise<T>,
): Promise<T> {
  const scope: PluginPromptBuildRequesterScope = { active: true, requester };
  return await hookRequesterScope.run(scope, async () => {
    try {
      return await run();
    } finally {
      scope.active = false;
    }
  });
}

export function readActivePluginPromptBuildRequesterContext():
  | PluginPromptBuildRequesterContext
  | undefined {
  const scope = hookRequesterScope.getStore();
  return scope?.active === true ? scope.requester : undefined;
}

export function withoutPluginPromptBuildRequesterContext<T>(run: () => T): T {
  return attemptRequesterScope.run(undefined, () => hookRequesterScope.run(undefined, run));
}

export function projectDelegatedPromptBuildRequesterRunParams(
  requester: PluginPromptBuildRequesterContext,
) {
  return {
    ...requester,
    messageChannel: requester.messageProvider,
    senderIsOwner: false as const,
  };
}
