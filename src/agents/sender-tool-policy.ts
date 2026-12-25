import { resolveToolsBySender } from "../config/group-policy.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseSessionDeliveryRoute } from "../routing/session-key.js";
import { resolveAgentConfig } from "./agent-scope.js";
import { pickSandboxToolPolicy } from "./sandbox-tool-policy.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";

type SenderToolPolicyParams = {
  config?: OpenClawConfig;
  agentId?: string;
  sessionKey?: string | null;
  messageProvider?: string | null;
  senderId?: string | null;
  senderAliases?: readonly string[];
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
};

export function resolveSenderToolPolicy(
  params: SenderToolPolicyParams,
): SandboxToolPolicy | undefined {
  const cfg = params.config;
  if (!cfg) {
    return undefined;
  }
  const messageProvider =
    parseSessionDeliveryRoute(params.sessionKey)?.channel ?? params.messageProvider;
  const sender = {
    messageProvider,
    senderId: params.senderId,
    senderAliases: params.senderAliases,
    senderName: params.senderName,
    senderUsername: params.senderUsername,
    senderE164: params.senderE164,
  };
  const agentTools =
    params.agentId && params.agentId.trim()
      ? resolveAgentConfig(cfg, params.agentId)?.tools
      : undefined;
  return pickSandboxToolPolicy(
    resolveToolsBySender({ toolsBySender: agentTools?.toolsBySender, ...sender }) ||
      resolveToolsBySender({ toolsBySender: cfg.tools?.toolsBySender, ...sender }),
  );
}
