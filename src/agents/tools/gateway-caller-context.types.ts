import type { GatewayUiCommandTarget } from "../../gateway/ui-command-target.types.js";
import type { ToolFsPolicy } from "../tool-fs-policy.types.js";

export type GatewayToolCallerSource = {
  fsPolicy?: ToolFsPolicy;
  agentSessionKey?: string;
  gatewayUiCommandTarget?: GatewayUiCommandTarget;
  agentChannel?: string;
  currentMessagingTarget?: string;
  currentChannelId?: string;
  agentTo?: string;
  agentAccountId?: string;
  currentThreadTs?: string;
  agentThreadId?: string | number;
};
