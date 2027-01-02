import type { SchemaContract } from "../../packages/gateway-protocol/src/schema-contract.js";
import type { AutomationResult } from "../../packages/gateway-protocol/src/schema/cron-automation-result.js";
import type {
  CronDeliveryPreview as CronDeliveryPreviewWire,
  CronJob as CronJobWire,
  CronRunLogEntry as CronRunLogWireEntry,
  CronUpdateParams as CronUpdateParamsWire,
} from "../../packages/gateway-protocol/src/schema/cron.types.js";
import type { AgentRunTerminalReplySnapshot } from "../agents/agent-run-terminal-reply.types.js";
import type { AgentTerminalSnapshot } from "../agents/agent-terminal-snapshot.js";
import type { OAuthRefreshFailureReason } from "../agents/auth-profiles/oauth-refresh-failure.js";
import type { EmbeddedAgentExecutionPhase } from "../agents/embedded-agent-runner/execution-phase.js";
import type { FailoverReason } from "../agents/failover/signal.js";
import type { NormalizeReplySkipReason } from "../auto-reply/reply/normalize-reply-skip-reason.js";
import type { ChannelId } from "../channels/plugins/types.public.js";
import type { SessionCreatedActor } from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { CronAuthenticatedChannelRequester } from "../gateway/cron-creator-authority-grant.types.js";
import type { HookExternalContentSource } from "../security/external-content.js";
import type { AutomationChecks } from "./automation-checks-schema.js";
import type { CronCompletionStatus } from "./completion-status.js";
import type { CronMessageEditTarget } from "./message-edit-targets.js";
import type {
  PluginCommandSchedule,
  PluginCommandScheduleBinding,
} from "./plugin-command-schedule.types.js";
import type { CronRuntimeAuthority } from "./runtime-authority.js";
import type {
  CronScheduledToolCallerOrigin,
  CronScheduledToolPolicy,
  CronToolsAllowExecTarget,
  CronToolsAllowExecTargetRequirement,
} from "./scheduled-tool-policy.js";
import type { CronStreamSandboxTarget } from "./stream-sandbox-target.js";
import type { CronActiveHours, CronJobBase, CronPacing } from "./types-shared.js";

export type { CronPacing } from "./types-shared.js";
export type {
  CronToolsAllowExecTarget,
  CronToolsAllowExecTargetRequirement,
} from "./scheduled-tool-policy.js";
export type { CronCompletionStatus } from "./completion-status.js";

export type CronSchedule = CronJobWire["schedule"];

type CronSessionTarget = "main" | "isolated" | "current" | `session:${string}`;

type CronWakeMode = CronJobWire["wakeMode"];

export type CronMessageChannel = ChannelId;

type CronDeliveryMode = "none" | "announce" | "webhook";

export type CronDelivery = {
  mode: CronDeliveryMode;
  target?: "owner";
  directPolicy?: "allow" | "block";
  channel?: CronMessageChannel;
  to?: string;
  threadId?: string | number;
  accountId?: string;
  bestEffort?: boolean;
  completionDestination?: CronCompletionDestination;
  failureDestination?: CronFailureDestination;
};

export type CronDeliveryPlan = Pick<
  CronDelivery,
  "mode" | "target" | "directPolicy" | "channel" | "to" | "threadId" | "accountId"
> & {
  source: "delivery";
  requested: boolean;
};

type CronCompletionDestination = {
  mode: "webhook";
  to?: string;
};

type CronFailureDestination = {
  channel?: CronMessageChannel;
  to?: string;
  threadId?: string | number;
  accountId?: string;
  mode?: "announce" | "webhook";
};

type CronFailureDestinationPatch = {
  [K in keyof CronFailureDestination]?: CronFailureDestination[K] | null;
};

export type CronDeliveryPatch = Partial<Pick<CronDelivery, "mode" | "bestEffort">> & {
  target?: "owner" | null;
  directPolicy?: "allow" | "block" | null;
  channel?: CronMessageChannel | null;
  to?: string | null;
  threadId?: string | number | null;
  accountId?: string | null;
  completionDestination?: CronCompletionDestination | null;
  failureDestination?: CronFailureDestinationPatch | null;
};

export type CronRunStatus = NonNullable<CronRunLogWireEntry["status"]>;

export type CronDeliveryStatus = NonNullable<CronRunLogWireEntry["deliveryStatus"]>;

export type CronWebhookDeliveryOutcome = {
  status: "delivered" | "not-delivered" | "unknown";
  error?: string;
  rejected?: true;
};

export type CronDeliveryTraceTarget = NonNullable<CronDeliveryTrace["intended"]>;

export type CronDeliveryTraceMessageTarget = NonNullable<
  CronDeliveryTrace["messageToolSentTo"]
>[number];

export type CronDeliveryTrace = NonNullable<CronRunLogWireEntry["delivery"]>;

export type CronFailureNotificationDelivery = NonNullable<
  CronRunLogWireEntry["failureNotificationDelivery"]
>;

export type CronResolvedDeliveryState = CronFailureNotificationDelivery & {
  deliverySuppressionReason?: NormalizeReplySkipReason;
  failureNotification: CronFailureNotificationDelivery;
};

export type CronDeliveryPreview = CronDeliveryPreviewWire;

export type CronRunTelemetry = Pick<CronRunLogWireEntry, "model" | "provider" | "usage">;

export type CronEvent = {
  agentTerminal?: AgentTerminalSnapshot;
  jobId: string;
  action: "added" | "updated" | "removed" | "started" | "finished" | "scheduled";
  job?: CronJob;
  runAtMs?: number;
  durationMs?: number;
  status?: CronRunStatus;
  completionStatus?: CronCompletionStatus;
  error?: string;
  summary?: string;
  result?: AutomationResult;
  diagnostics?: CronRunDiagnostics;
  delivered?: boolean;
  deliveryStatus?: CronDeliveryStatus;
  deliveryError?: string;
  deliverySuppressionReason?: NormalizeReplySkipReason;
  failureNotificationDelivery?: CronFailureNotificationDelivery;
  delivery?: CronDeliveryTrace;
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
  nextRunAtMs?: number;
  triggerFired?: boolean;
} & CronRunTelemetry;

export type CronRunDiagnosticSeverity = CronRunDiagnostic["severity"];

export type CronRunDiagnosticSource = CronRunDiagnostic["source"];

export type CronRunDiagnostic = CronRunDiagnostics["entries"][number];

export type CronRunDiagnostics = NonNullable<CronRunLogWireEntry["diagnostics"]>;

type MissingCreatorChannel = {
  kind: "missing-creator-channel";
};

export type CronRunErrorClassification =
  | { kind: "reason"; reason: FailoverReason }
  | MissingCreatorChannel
  | { kind: "permanent"; recovery?: "schedule" | "enable" | "occurrence" }
  | { kind: "session-conflict" }
  | { kind: "transient-preflight" }
  | { kind: "aborted" };

export type CronFailureNotificationDetail =
  | { kind: "invalid-target" }
  | (MissingCreatorChannel & { source?: "payload" | "trigger" })
  | { kind: "scheduler-execution-deadline" }
  | { kind: "command-exit"; exitCode: number }
  | { kind: "command-timeout"; mode: "wall-clock" | "no-output" }
  | {
      kind: "script-failure";
      source: "payload" | "trigger";
      code: CronTriggerFailureCode;
    }
  | { kind: "human-owner-unavailable"; catalogUnavailable: boolean }
  | { kind: "sender-not-owner" }
  | { kind: "agent-stall"; classification: string }
  | { kind: "token-budget"; tokenBudget: number };

export type CronAuthRecovery =
  | { kind: "none" }
  | { kind: "api-key-rejected" }
  | { kind: "no-usable-account" }
  | { kind: "oauth"; provider: string | null; reason: OAuthRefreshFailureReason };

export type CronRunOutcome = {
  agentTerminal?: AgentTerminalSnapshot;
  status: CronRunStatus;
  error?: string;
  executionStarted?: boolean;
  hadPotentialSideEffects?: boolean;
  admissionDeferred?: boolean;
  admissionDeferredReason?: "busy" | "active-hours";
  interruptedByRestart?: boolean;
  errorKind?: "delivery-target";
  errorClassification?: CronRunErrorClassification;
  terminalAuthRecovery?: CronAuthRecovery;
  failureNotificationDetail?: CronFailureNotificationDetail;
  summary?: string;
  conflictNotice?: string;
  result?: AutomationResult;
  checks?: AutomationChecks;
  replyDisposition?: AgentRunTerminalReplySnapshot["disposition"];
  sessionId?: string;
  sessionKey?: string;
  diagnostics?: CronRunDiagnostics;
  parentUnavailable?: CronParentUnavailable;
  rateLimitResetAt?: number;
};

export type CronParentUnavailable = {
  reason: "removed" | "archived";
  parentSessionKey: string;
};

export type CronRunDeliveryResult = {
  delivered?: boolean;
  deliveryAttempted?: boolean;
  deliveryError?: string;
  deliverySuppressionReason?: NormalizeReplySkipReason;
  deliveryState?: CronResolvedDeliveryState;
  delivery?: CronDeliveryTrace;
};

export type CronTriggerEvalOutcome = {
  checks?: AutomationChecks;
  fired: boolean;
  stateChanged: boolean;
  state?: unknown;
};

export type CronJobExecutionResult = CronRunOutcome &
  CronRunTelemetry &
  CronRunDeliveryResult & {
    manualRun?: boolean;
    hasNoticeOverflow?: true;
    unreadNoticeThroughMs?: number;
    exposedNoticeThroughMs?: number;
    nextCheck?: CronNextCheckProposal;
    scriptStateChanged?: boolean;
    scriptState?: unknown;
    triggerEval?: CronTriggerEvalOutcome;
  };

export type CronNextCheckProposal = {
  delayMs: number;
};

export type CronAgentExecutionPhase = EmbeddedAgentExecutionPhase | "result_ready";

export type CronAgentExecutionStarted = {
  jobId: string;
  agentId?: string;
  sessionId?: string;
  sessionKey?: string;
  runId?: string;
  isFallback?: boolean;
  phase?: CronAgentExecutionPhase;
  provider?: string;
  model?: string;
  backend?: string;
  source?: string;
  tool?: string;
  toolCallId?: string;
  itemId?: string;
};

export type CronAgentExecutionPhaseUpdate = CronAgentExecutionStarted & {
  phase: CronAgentExecutionPhase;
};

export type CronFailureAlert = Exclude<NonNullable<CronJobWire["failureAlert"]>, false>;

export type CronFailureAlertPatch = {
  [K in keyof CronFailureAlert]?: CronFailureAlert[K] | null;
};

export type CronPayload =
  | Exclude<CronJobWire["payload"], { kind: "agentTurn" }>
  | (Extract<CronJobWire["payload"], { kind: "agentTurn" }> & CronExternalContent);

export type CronPayloadPatch =
  | Exclude<CronPayloadPatchWire, { kind: "agentTurn" }>
  | (Extract<CronPayloadPatchWire, { kind: "agentTurn" }> & CronExternalContent);

type CronPayloadPatchWire = NonNullable<CronUpdateParamsWire["patch"]["payload"]>;

type CronExternalContent = {
  externalContentSource?: HookExternalContentSource;
};

type CronFailureScope = "run" | "trigger";

export type CronJobState = Omit<
  CronJobWire["state"],
  "admissionDeferred" | "deliverySuppressionReason" | "lastStatus"
> & {
  admissionDeferred?: NonNullable<CronJobWire["state"]["admissionDeferred"]> & {
    activeHoursEligibleAtMs?: number;
  };
  startupCatchupAtMs?: number;
  restartRetryConsumed?: true | { sessionId: string };
  restartResume?: {
    receiptId: string;
    sessionId: string;
    phase: "pending" | "running";
    remainingTimeoutMs?: number;
  };
  pacedNextRunAtMs?: number;
  forcePreservedNextRunAtMs?: number;
  unreadNoticeThroughMs?: number;
  exposedNoticeThroughMs?: number;
  pluginCommandRuns?: number;
  pluginCommandBinding?: PluginCommandScheduleBinding;
  queuedAtMs?: number;
  runningReceiptId?: string;
  conditionCheckReceiptId?: string;
  runSlotWaitReceiptId?: string;
  runSlotWaitProvider?: string;
  extraRunSlotReceiptId?: string;
  runningScheduleChangeId?: string;
  checkFailures?: {
    id: string;
    reports?: number;
    repairId?: string;
  }[];
  failureAlertIncident?: {
    /** Identity of the current routed renewal, independent of the aggregate incident. */
    renewalAlert?: { scope: CronFailureScope; signature: string; cooldownMs?: number };
    /** A condition can recover while the agent run still needs renewal. */
    renewalOutcomes?: Partial<
      Record<CronFailureScope, { id: string; atMs: number; signature: string }>
    >;
    signature?: string;
    scope: CronFailureScope;
  };
  lastFailureNotificationId?: string;
  scheduleErrorCount?: number;
  /** @deprecated Use lastRunStatus. */
  lastStatus?: "ok" | "error" | "skipped";
  deliverySuppressionReason?: NormalizeReplySkipReason;
};

type CronTrigger = SchemaContract<NonNullable<CronJobWire["trigger"]>>;

export type CronTriggerFailureCode =
  | "aborted"
  | "invalid_input"
  | "runtime_unavailable"
  | "timeout"
  | "output_limit_exceeded"
  | "snapshot_limit_exceeded"
  | "internal_error"
  | "plugin_reload_failed"
  | "tool_budget_exceeded";

export type CronScriptFailure = {
  kind: "error";
  code: CronTriggerFailureCode;
  error: string;
  errorClassification?: MissingCreatorChannel;
};

export type CronTriggerEvaluationResult =
  | {
      kind: "evaluated";
      fire: boolean;
      message?: string;
      state?: unknown;
      checks?: AutomationChecks;
    }
  | CronScriptFailure;

export type CronJob = CronJobBase<
  CronSchedule,
  CronSessionTarget,
  CronWakeMode,
  CronPayload,
  CronDelivery,
  CronFailureAlert | false
> & {
  declarationKey?: string;
  displayName?: string;
  streamExecutionHost?: "gateway" | "sandbox";
  payloadSource?: CronJobWire["payloadSource"];
  ownerProfileId?: string;
  pendingOwnerProfileId?: string;
  owner?: {
    agentId?: string;
    sessionKey?: string;
    accountId?: string;
  };
  scheduledToolPolicy?: CronScheduledToolPolicy;
  messageEditTargets?: CronMessageEditTarget[];
  trigger?: CronTrigger;
  state: CronJobState;
};

export type CronToolsAllowProvenance =
  | {
      version: 1;
      source: "final-executable-surface";
      callerOrigin?: CronScheduledToolCallerOrigin;
      channelRequester?: CronAuthenticatedChannelRequester;
    }
  | ({
      version: 1;
      source: "authenticated-requester";
    } & (
      | {
          callerOrigin: CronScheduledToolCallerOrigin;
          channelRequester?: CronAuthenticatedChannelRequester;
        }
      | {
          callerOrigin?: never;
          channelRequester: CronAuthenticatedChannelRequester;
        }
    ));

export type CronAccessSource = {
  kind: "gateway" | "openclaw-id";
  lineage?: import("../gateway/openclaw-id/schedule-lineage.js").ScheduleLineage;
  watcher?: "owner" | CronAuthenticatedChannelRequester;
  ownerScript?: true;
  unsigned?: true;
};

export type CronStoredJob = Omit<CronJob, "streamExecutionHost" | "payloadSource"> & {
  failureDeliveryIntent?: string;
  openClawIdSuspension?: import("../gateway/openclaw-id/schedule-lineage.js").ScheduleLineage & {
    wasEnabled: boolean;
  };
  scopeLimit?: string[];
  accessSource?: CronAccessSource;
  guestLimit?: import("../agents/participation-ceiling.js").BoundParticipationCeiling;
  ownerTransferPending?: true;
  useTransferredOwnerAccount?: true;
  pluginCommand?: PluginCommandSchedule;
  inferenceBinding?: import("./inference-binding.js").CronInferenceBinding;
  systemEventAccount?: "session";
  sourceConversation?: {
    sessionKey: string;
    sessionId: string;
    lifecycleRevision?: string;
  };
  streamSandbox?: CronStreamSandboxTarget;
  skillLibrarySelections?: SessionEntry["skillLibrarySelections"];
  createdActor?: SessionCreatedActor;
  toolsAllowProvenance?: CronToolsAllowProvenance;
  toolsAllowExecTarget?: CronToolsAllowExecTarget;
  toolsAllowExecTargetRequirement?: CronToolsAllowExecTargetRequirement;
  runtimeAuthority?: CronRuntimeAuthority;
  runtimeAuthorityRecoveryRequired?: true;
};

export type CronStoreFile = {
  version: 1;
  jobs: CronStoredJob[];
};

type CronJobStateInput = Partial<
  Omit<
    CronJobState,
    | "lastMeaningfulResult"
    | "review"
    | "autoDisabled"
    | "admissionDeferred"
    | "scheduleActivatedAtMs"
    | "retiredAtMs"
    | "oneShotEnded"
    | "unreadNoticeThroughMs"
    | "exposedNoticeThroughMs"
    | "streamSourceIdentity"
    | "sourceIdentity"
    | "runningReceiptId"
    | "restartRetryConsumed"
    | "restartResume"
    | "conditionCheckReceiptId"
    | "runSlotWaitReceiptId"
    | "runSlotWaitProvider"
    | "extraRunSlotReceiptId"
    | "runningScheduleChangeId"
    | "checkFailures"
    | "pluginCommandRuns"
    | "pluginCommandBinding"
  >
>;

export type CronJobCreate = Omit<
  CronJob,
  | "id"
  | "createdAtMs"
  | "updatedAtMs"
  | "state"
  | "scheduledToolPolicy"
  | "ownerProfileId"
  | "pendingOwnerProfileId"
  | "streamExecutionHost"
  | "payloadSource"
> & {
  activationPending?: true;
  id?: string;
  state?: CronJobStateInput;
};

export type CronJobPatch = Partial<
  Omit<
    CronJob,
    | "id"
    | "createdAtMs"
    | "state"
    | "payload"
    | "delivery"
    | "failureAlert"
    | "declarationKey"
    | "displayName"
    | "owner"
    | "pendingOwnerProfileId"
    | "scheduledToolPolicy"
    | "streamExecutionHost"
    | "payloadSource"
    | "pacing"
    | "activeHours"
    | "idleOnly"
    | "cyberAccessProgram"
    | "trigger"
    | "messageEditTargets"
  >
> & {
  displayName?: string | null;
  pacing?: CronPacing | null;
  activeHours?: CronActiveHours | null;
  idleOnly?: boolean | null;
  cyberAccessProgram?: CronJob["cyberAccessProgram"] | null;
  trigger?: CronTrigger | null;
  messageEditTargets?: CronMessageEditTarget[] | null;
  payload?: CronPayloadPatch;
  delivery?: CronDeliveryPatch;
  failureAlert?: CronFailureAlertPatch | false | null;
  state?: CronJobStateInput;
};
