import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { readConversationBindingRouteFacts } from "../../channels/conversation-binding-route-facts.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";

const chatAuthorities = resolveGlobalSingleton(
  Symbol.for("openclaw.replyDispatchChatOperatorAuthority"),
  () => new WeakMap<object, AdmittedRunOperatorAuthority>(),
);

export function resolveChatOperatorAuthority(
  ctx: object,
  effective: AdmittedRunOperatorAuthority | undefined,
): AdmittedRunOperatorAuthority | undefined {
  return effective && getCommandOwnerAuthority(ctx)?.operatorAuthority === effective
    ? effective
    : undefined;
}

export function isChatBoundToTargetSession(
  ctx: Parameters<typeof readConversationBindingRouteFacts>[0],
  isTargetSession: (boundSessionKey: string, boundAgentId: string) => boolean,
): boolean {
  const binding = readConversationBindingRouteFacts(ctx);
  return (
    binding?.kind === "agent" && isTargetSession(binding.targetSessionKey, binding.observedAgentId)
  );
}

export function bindReplyDispatchChatOperatorAuthority<T extends object>(
  hookContext: T,
  ctx: object,
  effective: AdmittedRunOperatorAuthority | undefined,
): T {
  const authority = resolveChatOperatorAuthority(ctx, effective);
  if (authority) {
    chatAuthorities.set(hookContext, authority);
  }
  return hookContext;
}

export function readReplyDispatchChatOperatorAuthority(
  hookContext: object,
): AdmittedRunOperatorAuthority | undefined {
  return chatAuthorities.get(hookContext);
}
