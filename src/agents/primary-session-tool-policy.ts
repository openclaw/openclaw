import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { messageProviderExcludesTool } from "./agent-tools.message-provider-policy.js";
import { isPrimaryBootstrapRun } from "./bootstrap-routing.js";
import type { resolveConversationQuestionInputMode } from "./conversation-capability-profile.js";
import { isToolAllowedByPolicyName } from "./tool-policy-match.js";

export const PRIMARY_SESSION_CORE_TOOL_NAMES = ["ask_user", "secrets"] as const;
export type PrimarySessionCoreToolName = (typeof PRIMARY_SESSION_CORE_TOOL_NAMES)[number];

type PrimarySessionToolRegistrationParams = {
  config?: OpenClawConfig;
  agentSessionKey?: string;
  pluginToolDenylist?: string[];
};

type AskUserTurnRefusalParams = {
  questionInputMode?: ReturnType<typeof resolveConversationQuestionInputMode>;
  clientCaps?: string[];
  listingClientCaps?: string[];
};

function resolvePrimarySessionToolDenylist(params: PrimarySessionToolRegistrationParams): string[] {
  return uniqueStrings([
    ...(params.config?.tools?.deny ?? []),
    ...(params.pluginToolDenylist ?? []),
  ]);
}

export function resolveAskUserTurnRefusal(params: AskUserTurnRefusalParams): string | undefined {
  return (params.questionInputMode !== "native" && params.questionInputMode !== "buttons") ||
    (params.clientCaps ?? params.listingClientCaps)?.includes(GATEWAY_CLIENT_CAPS.NO_QUESTION_INPUT)
    ? "ask_user cannot ask on this turn: this channel or client has no question input. Ask the question in your reply instead."
    : undefined;
}

export function shouldIncludePrimarySessionToolForOpenClawTools(
  toolName: PrimarySessionCoreToolName,
  params: PrimarySessionToolRegistrationParams,
): boolean {
  const sessionKey = params.agentSessionKey?.trim();
  if (!sessionKey) {
    return false;
  }
  const deny = resolvePrimarySessionToolDenylist(params);
  return isPrimaryBootstrapRun(sessionKey) && isToolAllowedByPolicyName(toolName, { deny });
}

// Suppress allowlist warnings only for primary-session tools omitted solely for lack of a session key.
// Keep deny, message-provider, and question-input gates active so real misconfigurations still warn.
export function resolveSessionlessPrimaryToolSuppressions(
  params: PrimarySessionToolRegistrationParams &
    AskUserTurnRefusalParams & {
      messageProvider?: string;
    },
): PrimarySessionCoreToolName[] | undefined {
  if (params.agentSessionKey?.trim()) {
    return undefined;
  }
  const deny = resolvePrimarySessionToolDenylist(params);
  const suppressed = PRIMARY_SESSION_CORE_TOOL_NAMES.filter(
    (toolName) =>
      !messageProviderExcludesTool(params.messageProvider, toolName) &&
      isToolAllowedByPolicyName(toolName, { deny }) &&
      (toolName !== "ask_user" || resolveAskUserTurnRefusal(params) === undefined),
  );
  return suppressed.length > 0 ? suppressed : undefined;
}
