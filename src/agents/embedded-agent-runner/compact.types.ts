import type { Model } from "openclaw/plugin-sdk/llm";
import type { CliSessionBinding, SessionEntry } from "../../config/sessions.js";
import type { SessionSourceAssertion } from "../../config/sessions/session-source-authority.js";
import type { ContextEngine, ContextEngineRuntimeContext } from "../../context-engine/types.js";
import type {
  ReplyOperation,
  SessionControllerSourceAdapter,
} from "../../sessions/session-controller.contracts.js";
import type { ExecToolDefaults } from "../bash-tools.exec-types.js";
import type { AgentHarnessCompactionSourceAuthority } from "../harness/host-source-authority.js";
import type { ModelCallUrgency } from "../run-trigger.js";
import type { AgentRuntimeAuthPlan, AgentRuntimePlan } from "../runtime-plan/types.js";
import type { CompactionRequestConstraints } from "../sessions/compaction/preparation.types.js";
import type { CompactionAppendPersistenceAsync } from "../sessions/session-compaction-persistence.js";
import type { AcceptedCompactionSuccessor } from "./compaction-successor.js";
import type { PreparedCompactionSession } from "./run/compaction-accounting-bridge.js";

export type CompactEmbeddedAgentSessionParams = Pick<
  import("./run/params.js").RunEmbeddedAgentParams,
  | "requireWorkspaceOnly"
  | "sessionTarget"
  | "sessionId"
  | "sessionKey"
  | "agentId"
  | "sandboxSessionKey"
  | "sandboxAgentId"
  | "messageChannel"
  | "messageProvider"
  | "clientCaps"
  | "pinnedWidgetAuthoring"
  | "chatType"
  | "agentAccountId"
  | "conversationRoutePeerId"
  | "conversationToolPolicy"
  | "requesterOrigin"
  | "operatorProfileId"
  | "conversationId"
  | "messageThreadId"
  | "currentChannelId"
  | "currentThreadTs"
  | "currentMessageId"
  | "authProfileId"
  | "authProfileIdSource"
  | "groupId"
  | "groupChannel"
  | "groupSpace"
  | "memberRoleIds"
  | "spawnedBy"
  | "inputProvenance"
  | "trustedInternalHandoff"
  | "toolsAllow"
  | "disableTools"
  | "runtimePluginToolGrant"
  | "scheduledToolPolicy"
  | "workspaceDir"
  | "bootstrapWorkspaceDir"
  | "cwd"
  | "permissionMode"
  | "sessionRoot"
  | "agentDir"
  | "config"
  | "toolOverrides"
  | "skillsSnapshot"
  | "senderIsOwner"
  | "provider"
  | "model"
  | "modelFallbacksOverride"
  | "contextTokenBudget"
  | "agentHarnessId"
  | "modelSelectionLocked"
  | "thinkLevel"
  | "reasoningLevel"
  | "bashElevated"
  | "lane"
  | "enqueue"
  | "extraSystemPrompt"
  | "sourceReplyDeliveryMode"
  | "ownerNumbers"
  | "abortSignal"
  | "allowGatewaySubagentBinding"
  | "oneShotCliRun"
> & {
  contextEngineAgentId?: string;
  runId?: string;
  memoryAudience?: import("../../plugins/memory-provider-types.js").MemoryAudience;
  memorySandboxed?: boolean;
  senderId?: string;
  senderName?: string;
  senderUsername?: string;
  senderE164?: string;
  resolvedApiKey?: string;
  nativeToolSurface?: "unrestricted" | "host-isolated";
  pluginHarnessToolPolicySafeDeniedTools?: readonly string[];
  sessionFile: string;
  currentTokenCount?: number;
  runtimeModel?: Model;
  contextEngine?: ContextEngine;
  contextEngineRuntimeContext?: ContextEngineRuntimeContext;
  cliSessionId?: string;
  cliSessionBinding?: CliSessionBinding;
  sessionEntry?: SessionEntry;
  runtimePlan?: AgentRuntimePlan;
  runtimeAuthPlan?: AgentRuntimeAuthPlan;
  execOverrides?: Pick<ExecToolDefaults, "host" | "mode" | "security" | "ask" | "node" | "nodeCwd">;
  customInstructions?: string;
  tokenBudget?: number;
  force?: boolean;
  trigger?: "budget" | "overflow" | "manual" | "volitional";
  modelCallUrgency?: ModelCallUrgency;
  diagId?: string;
  traceparent?: string;
  attempt?: number;
  maxAttempts?: number;
  /** @internal Refreshes the host watchdog when delegated native compaction makes progress. */
  compactionTimeoutReset?: () => void;
  /** @internal Host watchdog ceiling (epoch ms); the summary request ends one window before it. */
  compactionDeadlineAt?: number;
  onCompactionHookMessages?: (payload: {
    phase: "before" | "after";
    messages: string[];
    sessionId: string;
    sessionKey: string;
  }) => void | Promise<void>;
};

export type CompactEmbeddedAgentSessionRuntimeParams = Omit<
  CompactEmbeddedAgentSessionParams,
  "sessionFile"
> & {
  pluginExecutionAuthority?: import("../admitted-run-context.js").AdmittedRunOperatorAuthority;
  sessionFile?: string;
};

type QueuedCompactionHostCommit = {
  entry: AcceptedCompactionSuccessor["entry"];
  tokensAfter?: number;
};

export type QueuedCompactionHostOptions = CompactionRequestConstraints & {
  replyOperation?: ReplyOperation;
  sourceAuthority: AgentHarnessCompactionSourceAuthority;
  requester?: SessionControllerSourceAdapter["requester"];
  assertActive?: SessionSourceAssertion;
  preparedSession?: PreparedCompactionSession;
  withCompactionPersistenceAsync?: CompactionAppendPersistenceAsync;
  onCommitted?: (accepted: AcceptedCompactionSuccessor) => void;
  onTranscriptCommitted?: () => void;
  onHostCompactionCommitted?: (commit: QueuedCompactionHostCommit) => Promise<void> | void;
};
