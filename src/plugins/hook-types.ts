import type { AgentMessage } from "../../packages/agent-core/src/types.js";
import type { NormalizedUsage } from "../agents/usage.js";
import type { GetReplyOptions } from "../auto-reply/get-reply-options.types.js";
import type { ReplyPayload } from "../auto-reply/reply-payload.js";
import type {
  ReplyDispatchKind,
  ReplyDispatcher,
} from "../auto-reply/reply/reply-dispatcher.types.js";
import type { PrepareAssistantTranscriptMessage } from "../config/sessions/transcript-assistant-delivery.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { InstallPolicyRequestKind as PluginInstallRequestKind } from "../security/install-policy.js";
import type {
  PluginHookAgentContext,
  PluginHookContextWindow,
} from "./hook-agent-context.types.js";
import type {
  PluginHookAgentEndEvent,
  PluginHookBeforeAgentFinalizeEvent,
  PluginHookBeforeAgentFinalizeResult,
} from "./hook-agent-finalize.types.js";
import type {
  PluginHookBeforeAgentRunEvent,
  PluginHookBeforeModelResolveEvent,
  PluginHookBeforeModelResolveResult,
  PluginHookBeforePromptBuildEvent,
  PluginHookBeforePromptBuildResult,
} from "./hook-before-agent-start.types.js";
import type { PluginHookBeforeToolCallResult } from "./hook-before-tool-call-result.js";
import type { PluginHookChannelPairingRequestedHandler } from "./hook-channel-pairing.types.js";
import type { InputGateDecision } from "./hook-decision-types.js";
import type {
  PluginHookCronChangedEvent,
  PluginHookCronReconciledContext,
  PluginHookCronReconciledEvent,
  PluginHookGatewayContext,
  PluginHookGatewayStartEvent,
  PluginHookGatewayStopEvent,
} from "./hook-gateway.types.js";
import type { AsyncPluginHook } from "./hook-handler.types.js";
import type {
  PluginMessageHookHandlerMap,
  PluginHookMessageContext,
  PluginHookInboundClaimContext,
  PluginHookInboundClaimEvent,
} from "./hook-message.types.js";
import { MODEL_HOOK_METADATA, type ModelRequestHooks } from "./hook-model.types.js";
import type { PluginHookReplyDispatchEvent } from "./hook-reply-dispatch-event.types.js";
import type { PluginHookRunStoppedHandler } from "./hook-run-stopped.types.js";
import type { PluginHookSkillChangedEvent, PluginHookSkillContext } from "./hook-skill.types.js";
import type {
  PluginHookBeforeToolCallEvent,
  PluginHookToolContext,
} from "./hook-tool-context.types.js";
import type {
  PluginAgentTurnPrepareEvent,
  PluginAgentTurnPrepareResult,
  PluginHeartbeatPromptContributionEvent,
  PluginHeartbeatPromptContributionResult,
} from "./host-hook-turn-types.js";
import type { SkillInstallSpecMetadata } from "./install-security-scan.types.js";
import type { PluginHookSessionContext } from "./session-end-transcript.js";

export type { PluginHookReplyDispatchEvent } from "./hook-reply-dispatch-event.types.js";

export type {
  PluginHookAgentContext,
  PluginHookToolAuthority,
} from "./hook-agent-context.types.js";
export type {
  PluginHookAgentEndEvent,
  PluginHookBeforeAgentFinalizeEvent,
  PluginHookBeforeAgentFinalizeResult,
} from "./hook-agent-finalize.types.js";

export type {
  PluginHookBeforeAgentRunEvent,
  PluginHookBeforeModelResolveAttachment,
  PluginHookBeforeModelResolveEvent,
  PluginHookBeforeModelResolveResult,
  PluginHookBeforePromptBuildEvent,
  PluginHookBeforePromptBuildResult,
} from "./hook-before-agent-start.types.js";
export type {
  PluginHookChannelChatContext,
  PluginHookChannelContext,
  PluginHookChannelSenderContext,
} from "./hook-channel-context.types.js";
export type {
  PluginAgentTurnPrepareEvent,
  PluginAgentTurnPrepareResult,
  PluginHeartbeatPromptContributionEvent,
  PluginHeartbeatPromptContributionResult,
} from "./host-hook-turn-types.js";
export type {
  PluginHookInboundClaimContext,
  PluginHookInboundClaimEvent,
  PluginHookInboundMessageMetadata,
  PluginHookLocation,
  PluginHookMediaFact,
  PluginHookMessageReceivedEvent,
  PluginHookProviderUpdate,
} from "./hook-message.types.js";
export {
  PluginApprovalResolutions,
  type PluginApprovalResolution,
  type PluginHookBeforeToolCallResult,
} from "./hook-before-tool-call-result.js";
export type {
  PluginHookSkillArtifact,
  PluginHookSkillChangedEvent,
  PluginHookSkillContext,
} from "./hook-skill.types.js";

export type PluginHookName = keyof PluginHookHandlerMap;

type PluginHookMetadata = {
  conversationAccess?: boolean;
  conversationContent?: boolean;
  promptInjection?: boolean;
  voidTimeoutMs?: number;
  modifyingTimeoutMs?: number;
};

export const PLUGIN_HOOK_METADATA: Readonly<Record<PluginHookName, PluginHookMetadata>> = {
  before_model_resolve: { conversationAccess: true },
  ...MODEL_HOOK_METADATA,
  agent_turn_prepare: { conversationAccess: true, promptInjection: true },
  before_prompt_build: {
    conversationAccess: true,
    promptInjection: true,
    get modifyingTimeoutMs() {
      return resolveTimeoutMs("hooks.before-prompt-build", 15_000);
    },
  },
  before_agent_reply: { conversationAccess: true },
  before_agent_finalize: {
    conversationAccess: true,
    get modifyingTimeoutMs() {
      return resolveTimeoutMs("hooks.before-agent-finalize", 15_000);
    },
  },
  agent_end: {
    conversationAccess: true,
    get voidTimeoutMs() {
      return resolveTimeoutMs("hooks.agent-end", 30_000);
    },
  },
  before_compaction: {
    conversationContent: true,
    get voidTimeoutMs() {
      return resolveTimeoutMs("hooks.before-compaction", 30_000);
    },
  },
  after_compaction: {
    get voidTimeoutMs() {
      return resolveTimeoutMs("hooks.after-compaction", 30_000);
    },
  },
  before_reset: { conversationContent: true },
  before_channel_ingress: {
    conversationAccess: true,
    get modifyingTimeoutMs() {
      return resolveTimeoutMs("hooks.before-channel-ingress", 15_000);
    },
  },
  inbound_claim: {},
  channel_pairing_requested: {
    get voidTimeoutMs() {
      return resolveTimeoutMs("hooks.channel-pairing-requested", 2_000);
    },
  },
  message_received: {},
  message_sending: {
    get modifyingTimeoutMs() {
      return resolveTimeoutMs("hooks.message-sending", 15_000);
    },
  },
  reply_payload_sending: {
    get modifyingTimeoutMs() {
      return resolveTimeoutMs("hooks.reply-payload-sending", 15_000);
    },
  },
  message_sent: {},
  before_tool_call: {
    get modifyingTimeoutMs() {
      return resolveTimeoutMs("hooks.before-tool-call", 15_000);
    },
  },
  after_tool_call: {},
  tool_result_persist: {},
  before_message_write: {},
  public_session_published: {
    get voidTimeoutMs() {
      return resolveTimeoutMs("hooks.public-session-published", 100);
    },
  },
  public_session_card_media: {
    get modifyingTimeoutMs() {
      return resolveTimeoutMs("hooks.public-session-card-media", 100);
    },
  },
  session_start: {},
  session_end: { conversationContent: true },
  run_stopped: {},
  subagent_delivery_target: {},
  subagent_spawned: {},
  subagent_progress: {},
  subagent_ended: {},
  gateway_start: {},
  gateway_stop: {
    get voidTimeoutMs() {
      return resolveTimeoutMs("hooks.gateway-stop", 5_000);
    },
  },
  heartbeat_prompt_contribution: { promptInjection: true },
  cron_reconciled: {},
  cron_changed: {},
  skill_changed: {
    get voidTimeoutMs() {
      return resolveTimeoutMs("hooks.skill-changed", 30_000);
    },
  },
  before_dispatch: {},
  reply_dispatch: {},
  before_install: {
    get modifyingTimeoutMs() {
      return resolveTimeoutMs("hooks.before-install", 15_000);
    },
  },
  before_agent_run: {
    conversationAccess: true,
    get modifyingTimeoutMs() {
      return resolveTimeoutMs("hooks.before-agent-run", 15_000);
    },
  },
  resolve_exec_env: {
    get modifyingTimeoutMs() {
      return resolveTimeoutMs("hooks.resolve-exec-env", 15_000);
    },
  },
};

export const isPluginHookName = (hookName: unknown): hookName is PluginHookName =>
  typeof hookName === "string" && Object.hasOwn(PLUGIN_HOOK_METADATA, hookName);

export const isPromptInjectionHookName = (hookName: PluginHookName): boolean =>
  PLUGIN_HOOK_METADATA[hookName]?.promptInjection === true;

const PLUGIN_HOOK_AGENT_TRIGGERS = ["cron", "heartbeat", "user"] as const;

export type PluginHookAgentTrigger = (typeof PLUGIN_HOOK_AGENT_TRIGGERS)[number];

const pluginHookAgentTriggerSet = new Set<PluginHookAgentTrigger>(PLUGIN_HOOK_AGENT_TRIGGERS);

export const isPluginHookAgentTrigger = (trigger: unknown): trigger is PluginHookAgentTrigger =>
  typeof trigger === "string" && pluginHookAgentTriggerSet.has(trigger as PluginHookAgentTrigger);

export type PluginHookReplyDispatchKind = "agent" | "acp";

export const isPluginHookReplyDispatchKind = (kind: unknown): kind is PluginHookReplyDispatchKind =>
  kind === "agent" || kind === "acp";

export type PluginToolMatcher = readonly [string, ...string[]];

type PromptHookToolAuthority = true | "after-prefilter";

export type PluginHookRegistrationOptions<K extends PluginHookName> = {
  priority?: number;
  registrationId?: string;
  timeoutMs?: number;
} & (K extends "before_agent_reply"
  ? {
      eligibleTriggers?: readonly [PluginHookAgentTrigger, ...PluginHookAgentTrigger[]];
    }
  : { eligibleTriggers?: never }) &
  (K extends "reply_dispatch"
    ? {
        eligibleDispatchKinds?: readonly [
          PluginHookReplyDispatchKind,
          ...PluginHookReplyDispatchKind[],
        ];
      }
    : { eligibleDispatchKinds?: never }) &
  (K extends "before_tool_call" | "after_tool_call"
    ? { matcher?: PluginToolMatcher }
    : { matcher?: never }) &
  (K extends "before_prompt_build"
    ? {
        requiresToolAuthority?: PromptHookToolAuthority;
      }
    : { requiresToolAuthority?: never });

type PluginHookUsage = Pick<
  NormalizedUsage,
  | "input"
  | "output"
  | "cacheRead"
  | "cacheWrite"
  | "cacheTelemetry"
  | "cacheUnmeasuredInput"
  | "total"
>;

export type PluginHookBeforeAgentReplyEvent = {
  cleanedBody: string;
};

export type PluginHookBeforeAgentReplyResult = {
  handled: boolean;
  reply?: ReplyPayload;
  reason?: string;
};

export type PluginHookLlmInputEvent = {
  runId: string;
  sessionId: string;
  provider: string;
  model: string;
  systemPrompt?: string;
  prompt: string;
  historyMessages: unknown[];
  imagesCount: number;
  tools?: unknown[];
};

type PluginHookModelCallBaseEvent = PluginHookContextWindow & {
  runId: string;
  callId: string;
  sessionKey?: string;
  sessionId?: string;
  provider: string;
  model: string;
  api?: string;
  transport?: string;
};

export type PluginHookModelCallStartedEvent = PluginHookModelCallBaseEvent;

export type PluginHookModelCallEndedEvent = PluginHookModelCallBaseEvent & {
  durationMs: number;
  outcome: "completed" | "error";
  errorCategory?: string;
  failureKind?: "aborted" | "connection_closed" | "connection_reset" | "terminated" | "timeout";
  requestPayloadBytes?: number;
  responseStreamBytes?: number;
  timeToFirstByteMs?: number;
  upstreamRequestIdHash?: string;
};

export type PluginHookLlmOutputEvent = PluginHookContextWindow & {
  runId: string;
  sessionId: string;
  provider: string;
  model: string;
  resolvedRef?: string;
  harnessId?: string;
  prompt?: string;
  assistantTexts: string[];
  lastAssistant?: unknown;
  usage?: PluginHookUsage;
  reasoningEffort?: string;
  fastMode?: boolean;
};

type PluginHookBeforeCompactionEvent = {
  messageCount: number;
  compactingCount?: number;
  tokenCount?: number;
  messages?: unknown[];
  sessionFile?: string;
};

type PluginHookBeforeResetEvent = {
  sessionFile?: string;
  messages?: unknown[];
  reason?: string;
};

type PluginHookAfterCompactionEvent = {
  messageCount: number;
  tokenCount?: number;
  compactedCount: number;
  sessionFile?: string;
  previousSessionId?: string;
};

export type PluginHookInboundClaimResult = {
  handled: boolean;
  reply?: ReplyPayload;
};

export type PluginHookBeforeDispatchEvent = {
  messageId?: string;
  content: string;
  body?: string;
  channel?: string;
  sessionKey?: string;
  senderId?: string;
  replyToId?: string;
  replyToIdFull?: string;
  replyToBody?: string;
  replyToSender?: string;
  replyToIsQuote?: boolean;
  isGroup?: boolean;
  timestamp?: number;
};

export type PluginHookBeforeDispatchContext = {
  messageId?: string;
  channelId?: string;
  accountId?: string;
  conversationId?: string;
  sessionKey?: string;
  senderId?: string;
  replyToId?: string;
  replyToIdFull?: string;
  replyToBody?: string;
  replyToSender?: string;
  replyToIsQuote?: boolean;
};

export type PluginHookBeforeDispatchResult = {
  handled: boolean;
  text?: string;
};

export type PluginHookReplyDispatchContext = {
  dispatchKind?: PluginHookReplyDispatchKind;
  cfg: OpenClawConfig;
  dispatcher: ReplyDispatcher;
  abortSignal?: AbortSignal;
  onReplyStart?: () => Promise<void> | void;
  /** @deprecated Use onPreparedAgentRunStart. Final compatibility day: 2026-12-31. Removal in the first January 2027 stable release. */
  onAgentRunStart?: GetReplyOptions["onAgentRunStart"];
  onPreparedAgentRunStart?: GetReplyOptions["onPreparedAgentRunStart"];
  turnAdoption?: { adopt: () => Promise<void>; assertCurrent: () => void };
  userTurnTranscriptRecorder?: GetReplyOptions["userTurnTranscriptRecorder"];
  prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
  recordProcessed: (
    outcome: "completed" | "skipped" | "error",
    opts?: {
      reason?: string;
      error?: string;
    },
  ) => void;
  markIdle: (reason: string) => void;
};

export type PluginHookReplyDispatchResult = {
  handled: boolean;
  queuedFinal: boolean;
  counts: Record<ReplyDispatchKind, number>;
};

export type PluginHookReplyUsageState = {
  provider?: string;
  model?: string;
  resolvedRef?: string;
  reasoningEffort?: string;
  fastMode?: boolean;
  fallbackUsed?: boolean;
  agentId?: string;
  sessionId?: string;
  chatType?: string;
  authMode?: string;
  overrideSource?: string;
  requested?: string;
  turnUsd?: number;
  durationMs?: number;
  identity?: { name?: string; emoji?: string; avatar?: string };
  compactionCount?: number;
  contextTokenBudget?: number;
  contextUsedTokens?: number;
  usage?: PluginHookUsage;
  lastUsage?: PluginHookUsage;
};

export type PluginHookReplyPayloadSendingEvent = {
  payload: PluginHookReplyPayload;
  kind: ReplyDispatchKind;
  channel?: string;
  sessionKey?: string;
  runId?: string;
  usageState?: PluginHookReplyUsageState;
};

export type PluginHookReplyPayload = Omit<ReplyPayload, "trustedLocalMedia">;
export type PluginHookReplyPayloadSendingContext = PluginHookMessageContext;

export type PluginHookReplyPayloadSendingResult = {
  payload?: PluginHookReplyPayload;
  cancel?: boolean;
  reason?: string;
};

export type {
  PluginHookBeforeToolCallEvent,
  PluginHookToolKind,
  PluginHookToolInputKind,
  PluginHookToolRequesterContext,
  PluginHookToolContext,
} from "./hook-tool-context.types.js";

export type PluginHookAfterToolCallEvent = {
  toolName: string;
  params: Record<string, unknown>;
  runId?: string;
  toolCallId?: string;
  result?: unknown;
  error?: string;
  durationMs?: number;
};

export type PluginHookToolResultPersistContext = {
  agentId?: string;
  sessionKey?: string;
  toolName?: string;
  toolCallId?: string;
};

export type PluginHookToolResultPersistEvent = {
  toolName?: string;
  toolCallId?: string;
  message: AgentMessage;
  isSynthetic?: boolean;
};

export type PluginHookToolResultPersistResult = {
  message?: AgentMessage;
};

export type PluginHookBeforeMessageWriteEvent = {
  message: AgentMessage;
  sessionKey?: string;
  agentId?: string;
};

export type PluginHookBeforeMessageWriteResult = {
  block?: boolean;
  message?: AgentMessage;
};

export type PluginHookSessionStartEvent = {
  sessionId: string;
  sessionKey?: string;
  resumedFrom?: string;
};

export type PluginHookSessionEndReason =
  | "new"
  | "reset"
  | "idle"
  | "daily"
  | "compaction"
  | "deleted"
  | "shutdown"
  | "restart"
  | "unknown";

export type PluginHookSessionEndEvent = {
  sessionId: string;
  sessionKey?: string;
  messageCount: number;
  durationMs?: number;
  reason?: PluginHookSessionEndReason;
  sessionFile?: string;
  transcriptArchived?: boolean;
  nextSessionId?: string;
  nextSessionKey?: string;
};

type PluginHookSubagentContext = {
  runId?: string;
  childSessionKey?: string;
  requesterSessionKey?: string;
};

type PluginHookSubagentTargetKind = "subagent" | "acp";

type PluginHookSubagentRequester = {
  channel?: string;
  accountId?: string;
  to?: string;
  threadId?: string | number;
  channelId?: string | number;
  messageId?: string | number;
};

type PluginHookSubagentSpawnBase = {
  childSessionKey: string;
  agentId: string;
  label?: string;
  mode: "run" | "session";
  requester?: PluginHookSubagentRequester;
  threadRequested: boolean;
};

type PluginHookSubagentDeliveryTargetEvent = {
  childSessionKey: string;
  requesterSessionKey: string;
  requesterOrigin?: {
    channel?: string;
    accountId?: string;
    to?: string;
    threadId?: string | number;
  };
  childRunId?: string;
  spawnMode?: "run" | "session";
  expectsCompletionMessage: boolean;
};

/**
 * @deprecated Core route projection resolves subagent delivery targets from
 * `SessionBindingRecord` and channel `resolveDeliveryTarget`. This hook result
 * remains for plugin compatibility during the transition.
 */
export type PluginHookSubagentDeliveryTargetResult = {
  origin?: {
    channel?: string;
    accountId?: string;
    to?: string;
    threadId?: string | number;
  };
};

type PluginHookSubagentSpawnedEvent = PluginHookSubagentSpawnBase & {
  runId: string;
  resolvedModel?: string;
  resolvedProvider?: string;
};

type PluginHookSubagentProgressEvent =
  | {
      phase: "started";
      runId: string;
      childSessionKey: string;
      requester?: PluginHookSubagentRequester;
    }
  | {
      phase: "ended";
      runId: string;
      childSessionKey: string;
      outcome: "ok" | "error" | "timeout" | "killed" | "unknown";
      requester?: PluginHookSubagentRequester;
    };

type PluginHookSubagentEndedEvent = {
  targetSessionKey: string;
  targetKind: PluginHookSubagentTargetKind;
  reason: string;
  sendFarewell?: boolean;
  accountId?: string;
  runId?: string;
  endedAt?: number;
  outcome?: "ok" | "error" | "timeout" | "killed" | "reset" | "deleted";
  error?: string;
};

export type PluginInstallTargetType = "skill" | "plugin";
export type PluginInstallSourcePathKind = "file" | "directory";

type PluginInstallFinding = {
  ruleId: string;
  severity: "info" | "warn" | "critical";
  file: string;
  line: number;
  message: string;
};

export type PluginHookBeforeInstallRequest = {
  kind: PluginInstallRequestKind;
  mode: "install" | "update";
  requestedSpecifier?: string;
};

/** @public Part of the stable native plugin contract facade. */
export type PluginHookBeforeInstallBuiltinScan = {
  status: "ok" | "error";
  scannedFiles: number;
  critical: number;
  warn: number;
  info: number;
  findings: PluginInstallFinding[];
  error?: string;
};

export type PluginHookBeforeInstallSkill = {
  installId: string;
  installSpec?: SkillInstallSpecMetadata;
};

export type PluginHookBeforeInstallPlugin = {
  pluginId: string;
  contentType: "bundle" | "package" | "file";
  packageName?: string;
  manifestId?: string;
  version?: string;
  extensions?: string[];
};

export type PluginHookBeforeInstallContext = {
  targetType: PluginInstallTargetType;
  requestKind: PluginInstallRequestKind;
  origin?: string;
};

export type PluginHookBeforeInstallEvent = {
  targetType: PluginInstallTargetType;
  targetName: string;
  sourcePath: string;
  sourcePathKind: PluginInstallSourcePathKind;
  origin?: string;
  request: PluginHookBeforeInstallRequest;
  builtinScan: PluginHookBeforeInstallBuiltinScan;
  skill?: PluginHookBeforeInstallSkill;
  plugin?: PluginHookBeforeInstallPlugin;
};

type PluginHookBeforeInstallResult = {
  findings?: PluginInstallFinding[];
  block?: boolean;
  blockReason?: string;
};

type PluginHookBeforeAgentRunResult = InputGateDecision | void;

export type PluginHookResolveExecEnvEvent = {
  sessionKey?: string;
  toolName: "exec";
  host: "gateway" | "sandbox" | "node";
};

export type PluginHookResolveExecEnvContext = PluginHookAgentContext;

type RuntimeHooks = PluginMessageHookHandlerMap & ModelRequestHooks;

export type PluginHookHandlerMap = RuntimeHooks & {
  agent_turn_prepare: AsyncPluginHook<
    PluginAgentTurnPrepareEvent,
    PluginHookAgentContext,
    PluginAgentTurnPrepareResult
  >;
  before_model_resolve: AsyncPluginHook<
    PluginHookBeforeModelResolveEvent,
    PluginHookAgentContext,
    PluginHookBeforeModelResolveResult
  >;
  before_prompt_build: AsyncPluginHook<
    PluginHookBeforePromptBuildEvent,
    PluginHookAgentContext,
    PluginHookBeforePromptBuildResult
  >;
  before_agent_reply: AsyncPluginHook<
    PluginHookBeforeAgentReplyEvent,
    PluginHookAgentContext,
    PluginHookBeforeAgentReplyResult
  >;
  model_call_started: AsyncPluginHook<PluginHookModelCallStartedEvent, PluginHookAgentContext>;
  model_call_ended: AsyncPluginHook<PluginHookModelCallEndedEvent, PluginHookAgentContext>;
  llm_input: AsyncPluginHook<PluginHookLlmInputEvent, PluginHookAgentContext>;
  llm_output: AsyncPluginHook<PluginHookLlmOutputEvent, PluginHookAgentContext>;
  before_agent_finalize: AsyncPluginHook<
    PluginHookBeforeAgentFinalizeEvent,
    PluginHookAgentContext,
    PluginHookBeforeAgentFinalizeResult
  >;
  agent_end: AsyncPluginHook<PluginHookAgentEndEvent, PluginHookAgentContext>;
  before_compaction: AsyncPluginHook<PluginHookBeforeCompactionEvent, PluginHookAgentContext>;
  after_compaction: AsyncPluginHook<PluginHookAfterCompactionEvent, PluginHookAgentContext>;
  before_reset: AsyncPluginHook<PluginHookBeforeResetEvent, PluginHookAgentContext>;
  inbound_claim: AsyncPluginHook<
    PluginHookInboundClaimEvent,
    PluginHookInboundClaimContext,
    PluginHookInboundClaimResult
  >;
  channel_pairing_requested: PluginHookChannelPairingRequestedHandler;
  before_dispatch: AsyncPluginHook<
    PluginHookBeforeDispatchEvent,
    PluginHookBeforeDispatchContext,
    PluginHookBeforeDispatchResult
  >;
  reply_dispatch: AsyncPluginHook<
    PluginHookReplyDispatchEvent,
    PluginHookReplyDispatchContext,
    PluginHookReplyDispatchResult
  >;
  reply_payload_sending: AsyncPluginHook<
    PluginHookReplyPayloadSendingEvent,
    PluginHookReplyPayloadSendingContext,
    PluginHookReplyPayloadSendingResult
  >;
  before_tool_call: AsyncPluginHook<
    PluginHookBeforeToolCallEvent,
    PluginHookToolContext,
    PluginHookBeforeToolCallResult
  >;
  after_tool_call: AsyncPluginHook<PluginHookAfterToolCallEvent, PluginHookToolContext>;
  tool_result_persist: (
    event: PluginHookToolResultPersistEvent,
    ctx: PluginHookToolResultPersistContext,
  ) => PluginHookToolResultPersistResult | void;
  before_message_write: (
    event: PluginHookBeforeMessageWriteEvent,
    ctx: { agentId?: string; sessionKey?: string },
  ) => PluginHookBeforeMessageWriteResult | void;
  public_session_published: AsyncPluginHook<
    { publicationId: string; title: string },
    { agentId: string }
  >;
  public_session_card_media: AsyncPluginHook<
    { publicationId: string; title: string; revision?: string },
    { agentId: string },
    {
      revision: string;
      video: Uint8Array;
      poster: Uint8Array;
      width: number;
      height: number;
      site?: string;
      title?: string;
      pending?: boolean;
    }
  >;
  session_start: AsyncPluginHook<PluginHookSessionStartEvent, PluginHookSessionContext>;
  session_end: AsyncPluginHook<PluginHookSessionEndEvent, PluginHookSessionContext>;
  run_stopped: PluginHookRunStoppedHandler;
  subagent_delivery_target: AsyncPluginHook<
    PluginHookSubagentDeliveryTargetEvent,
    PluginHookSubagentContext,
    PluginHookSubagentDeliveryTargetResult
  >;
  subagent_spawned: AsyncPluginHook<PluginHookSubagentSpawnedEvent, PluginHookSubagentContext>;
  subagent_progress: AsyncPluginHook<PluginHookSubagentProgressEvent, PluginHookSubagentContext>;
  subagent_ended: AsyncPluginHook<PluginHookSubagentEndedEvent, PluginHookSubagentContext>;
  gateway_start: AsyncPluginHook<PluginHookGatewayStartEvent, PluginHookGatewayContext>;
  gateway_stop: AsyncPluginHook<PluginHookGatewayStopEvent, PluginHookGatewayContext>;
  heartbeat_prompt_contribution: AsyncPluginHook<
    PluginHeartbeatPromptContributionEvent,
    PluginHookAgentContext,
    PluginHeartbeatPromptContributionResult
  >;
  cron_reconciled: AsyncPluginHook<PluginHookCronReconciledEvent, PluginHookCronReconciledContext>;
  cron_changed: AsyncPluginHook<PluginHookCronChangedEvent, PluginHookGatewayContext>;
  skill_changed: AsyncPluginHook<PluginHookSkillChangedEvent, PluginHookSkillContext>;
  before_install: AsyncPluginHook<
    PluginHookBeforeInstallEvent,
    PluginHookBeforeInstallContext,
    PluginHookBeforeInstallResult
  >;
  before_agent_run: (
    event: PluginHookBeforeAgentRunEvent,
    ctx: PluginHookAgentContext,
  ) => Promise<PluginHookBeforeAgentRunResult> | PluginHookBeforeAgentRunResult;
  resolve_exec_env: AsyncPluginHook<
    PluginHookResolveExecEnvEvent,
    PluginHookResolveExecEnvContext,
    Record<string, string>
  >;
};

export type PluginHookRegistration<K extends PluginHookName = PluginHookName> = {
  pluginId: string;
  registrationId?: string;
  hookName: K;
  handler: PluginHookHandlerMap[K];
  matcher?: PluginToolMatcher;
  priority?: number;
  timeoutMs?: number;
  eligibleTriggers?: readonly PluginHookAgentTrigger[];
  eligibleDispatchKinds?: readonly PluginHookReplyDispatchKind[];
  requiresToolAuthority?: PromptHookToolAuthority;
  conversationAccessAllowed?: true;
  source: string;
};
