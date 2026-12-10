import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { ExecPolicyOverrides } from "../exec-defaults.js";
import type { PreparedSessionPermissionPolicy } from "../tool-fs-policy.types.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";

export type AgentStepSession = {
  sessionId: string;
  lifecycleRevision?: string;
};

export type SessionsSendToolOptions = {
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
  /** A retained replay whose target had a task when it was held. */
  expectTargetTask?: boolean;
  /** A retained replay uses its host-owned source assertion and cannot ask for fresh approval. */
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
  /** Backend-derived target incarnation; never sourced from model arguments. */
  expectedTargetSessionId?: string;
  expectedTargetStorePath?: string;
  /** Host adapter owns delivery/completion; not a model-facing option or an identity fence. */
  completionOwner?: "caller";
  /** Backend-owned downstream operation id; never sourced from model arguments. */
  idempotencyKey?: string;
  signal?: AbortSignal;
  /** Current host/worker source authority; never model input. */
  assertSourceCurrent?: () => void;
};
