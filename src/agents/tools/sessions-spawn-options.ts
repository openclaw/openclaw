import type { CyberAccessProgram } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { TelegramPostingRestriction } from "../../channels/telegram-posting-restrictions.types.js";
import type { ReplyToMode } from "../../config/types.base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SpawnedToolContext } from "../spawned-context.js";
import type {
  countActiveRunsForSession,
  registerSubagentRun,
} from "../subagents/registry/subagent-registry.js";
import type { InProcessGatewayCaller } from "./in-process-gateway.js";

export type SessionsSpawnToolOptions = {
  callGateway?: InProcessGatewayCaller;
  registerRun?: typeof registerSubagentRun;
  countActiveRuns?: typeof countActiveRunsForSession;
  agentSessionKey?: string;
  /** Trusted parent invocation fact, not a model-facing spawn parameter. */
  senderIsOwner?: boolean;
  telegramPostingRestrictions?: readonly TelegramPostingRestriction[];
  requesterTurnRunId?: string;
  /** Exact host-minted message turn used only to bind sessions_create to delivered roots. */
  messageActionTurnCapability?: string;
  /** Separate key used only for completion routing (registerSubagentRun requesterSessionKey). */
  completionOwnerKey?: string;
  agentChannel?: string;
  agentAccountId?: string;
  agentTo?: string;
  agentThreadId?: string | number;
  currentMessagingTarget?: string;
  currentChannelId?: string;
  currentThreadTs?: string;
  /** Host-minted provenance of the ambient current conversation for thread binding. */
  currentConversationOrigin?: import("../../gateway/mcp-grant-store.js").McpCurrentConversationOrigin;
  currentMessageId?: string | number;
  replyToMode?: ReplyToMode;
  sandboxed?: boolean;
  config?: OpenClawConfig;
  /** Explicit agent ID override for cron/hook sessions where session key parsing may not work. */
  requesterAgentIdOverride?: string;
  requesterRunId?: string;
  swarmCollector?: boolean;
  /** Backend-derived parent incarnation; never sourced from model arguments. */
  expectedParentSessionId?: string;
  /** Host-owned sessions_create mode: a visible session without supervision or completion. */
  independent?: boolean;
  /** Receipt-bound lineage for an independent channel opener; never model-authored. */
  independentParentSessionKey?: string;
  /** Retry identity derived from the same provider-confirmed root receipt. */
  independentIdempotencyKey?: string;
  signal?: AbortSignal;
  /** Retained host invocation, checked before preparation and creation. */
  assertActive?: () => void;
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
};
