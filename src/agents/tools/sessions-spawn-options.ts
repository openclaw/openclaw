import type { CyberAccessProgram } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { TelegramPostingRestriction } from "../../channels/telegram-posting-restrictions.types.js";
import type { ReplyToMode } from "../../config/types.base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SpawnedToolContext } from "../spawned-context.js";
import type {
  countActiveRunsForSession,
  registerSubagentRun,
} from "../subagents/registry/subagent-registry.js";
import type { ResolveSubagentAttachmentReference } from "../subagents/spawn/subagent-spawn-contract.js";
import type { InProcessGatewayCaller } from "./in-process-gateway.js";

export type SessionsSpawnToolOptions = {
  callGateway?: InProcessGatewayCaller;
  registerRun?: typeof registerSubagentRun;
  countActiveRuns?: typeof countActiveRunsForSession;
  agentSessionKey?: string;
  senderIsOwner?: boolean;
  telegramPostingRestrictions?: readonly TelegramPostingRestriction[];
  requesterTurnRunId?: string;
  completionOwnerKey?: string;
  agentChannel?: string;
  agentAccountId?: string;
  agentTo?: string;
  agentThreadId?: string | number;
  currentMessagingTarget?: string;
  currentChannelId?: string;
  currentThreadTs?: string;
  currentConversationOrigin?: import("../../gateway/mcp-grant-store.js").McpCurrentConversationOrigin;
  currentMessageId?: string | number;
  replyToMode?: ReplyToMode;
  sandboxed?: boolean;
  config?: OpenClawConfig;
  requesterAgentIdOverride?: string;
  requesterRunId?: string;
  swarmCollector?: boolean;
  oneShotCliRun?: boolean;
  expectedParentSessionId?: string;
  independent?: boolean;
  signal?: AbortSignal;
  assertActive?: () => void;
  /** Resolves authorized, host-managed attachment handles. Never expose raw bytes here. */
  resolveAttachmentReference?: ResolveSubagentAttachmentReference;
} & SpawnedToolContext;

type VisibleSessionsSpawnOptions = SessionsSpawnToolOptions & {
  onSpawnEffectsStart?: () => void;
  assertActive?: () => void;
};

export type VisibleSessionSpawnParams = {
  raw: Record<string, unknown>;
  task: string;
  taskName?: string;
  label: string;
  runtime: "subagent" | "acp";
  requestedAgentId?: string;
  runTimeoutSeconds?: number;
  sandbox: "inherit" | "require";
  expectsCompletionMessage: boolean;
  cyberAccessProgram?: CyberAccessProgram;
  options?: VisibleSessionsSpawnOptions;
  /** Set when a placed parent's child inherits its exact profile. */
  inheritedPlacement?: import("./sessions-spawn-cloud.js").InheritedChildPlacement;
};
