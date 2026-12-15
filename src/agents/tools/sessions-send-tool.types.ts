import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import type { PreparedSessionPermissionPolicy } from "../tool-fs-policy.types.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";

export type AgentStepSession = {
  sessionId: string;
  lifecycleRevision?: string;
};

export type SessionsSendReplyDestination = {
  channel: string;
  to: string;
  accountId?: string;
  threadId?: string;
};

export class PostedSessionReply {
  constructor(
    readonly sessionKey: string,
    readonly sessionId: string,
    readonly destination: SessionsSendReplyDestination,
  ) {}
}

export type SessionsSendToolOptions = {
  replyDestination?: SessionsSendReplyDestination;
  swarmCollector?: boolean;
  sessionPermissionPolicy?: PreparedSessionPermissionPolicy;
  execOverrides?: ExecPolicyOverrides;
  modelProvider?: string;
  modelId?: string;
  sessionId?: string;
  runId?: string;
  onYield?: import("./sessions-yield-tool.js").SessionsYieldCallback;
  senderIsOwner?: boolean;
  scheduledToolTargets?: import("../../cron/execution-context-registry.js").ScheduledToolTargets;
  expectTargetTask?: boolean;
  retainedReplay?: true;
  workerPlacement?: boolean;
  agentId?: string;
  agentSessionKey?: string;
  agentSessionId?: string;
  requesterTurnRunId?: string;
  inheritedToolPolicySource?: "sender";
  agentChannel?: string;
  requesterOrigin?: DeliveryContext;
  currentConversationOrigin?: import("../../gateway/mcp-grant-store.js").McpCurrentConversationOrigin;
  sandboxed?: boolean;
  config?: OpenClawConfig;
  callGateway?: AgentToolGatewayRequestCaller;
  expectedTargetSessionId?: string;
  expectedTargetStorePath?: string;
  completionOwner?: "caller";
  idempotencyKey?: string;
  signal?: AbortSignal;
  assertSourceCurrent?: () => void;
};
