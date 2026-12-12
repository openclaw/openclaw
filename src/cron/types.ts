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
import type { EmbeddedAgentExecutionPhase } from "../agents/embedded-agent-runner/execution-phase.js";
/** Cron scheduling, delivery, diagnostics, and store data contracts. */
import type { FailoverReason } from "../agents/failover/signal.js";
import type { NormalizeReplySkipReason } from "../auto-reply/reply/normalize-reply-skip-reason.js";
import type { ChannelId } from "../channels/plugins/types.public.js";
import type { SessionCreatedActor } from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { CronAuthenticatedChannelRequester } from "../gateway/cron-creator-authority-grant.types.js";
import type { HookExternalContentSource } from "../security/external-content.js";
import type { CronCompletionStatus } from "./completion-status.js";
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

/** Supported schedule forms persisted in cron job specs. */
// on-exit watchers belong to the Gateway ProcessSupervisor, outside agent-turn
// teardown; events use the normal cron pipeline and bound-session delivery.
// computeNextRunAtMs returns undefined for on-exit and stream schedules.
// Cron staggerMs=0 keeps exact timing; stream command argv emits trigger lines,
// with match carrying the required JavaScript regex source when mode is "match".
export type CronSchedule = CronJobWire["schedule"];

/** Runtime target that decides whether a job joins main, isolated, or a named session. */
type CronSessionTarget = "main" | "isolated" | "current" | `session:${string}`;

/** Wake policy for main-session jobs waiting on heartbeat/user activity. */
type CronWakeMode = CronJobWire["wakeMode"];

/** Messaging channel id accepted by cron delivery settings. */
export type CronMessageChannel = ChannelId;

/** Delivery mode for job completion output. */
type CronDeliveryMode = "none" | "announce" | "webhook";

export type FailureThreadMove = { alert: boolean; destination: boolean };

/** Completion delivery configuration for cron job output. */
export type CronDelivery = {
  mode: CronDeliveryMode;
  /** Resolve the owner's current direct-message route at execution time. */
  target?: "owner";
  directPolicy?: "allow" | "block";
  channel?: CronMessageChannel;
  to?: string;
  /** Explicit thread/topic id for channels that support threaded delivery. */
  threadId?: string | number;
  /** Explicit channel account id for multi-account setups (e.g. multiple Telegram bots). */
  accountId?: string;
  bestEffort?: boolean;
  /** Additional webhook destination used when a job must keep chat delivery. */
  completionDestination?: CronCompletionDestination;
  /** Separate destination for failure notifications. */
  failureDestination?: CronFailureDestination;
};

/** Webhook completion destination used alongside chat delivery. */
type CronCompletionDestination = {
  mode: "webhook";
  to?: string;
};

/** Destination override for failed-run notifications. */
type CronFailureDestination = {
  channel?: CronMessageChannel;
  to?: string;
  threadId?: string | number;
  accountId?: string;
  mode?: "announce" | "webhook";
};

/** Partial failure-destination update shape; null clears individual override fields. */
type CronFailureDestinationPatch = {
  [K in keyof CronFailureDestination]?: CronFailureDestination[K] | null;
};

/** Partial delivery update shape; null clears optional delivery destinations or fields. */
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

/** Execution outcome, separate from delivery outcome. */
export type CronRunStatus = NonNullable<CronRunLogWireEntry["status"]>;

/** Delivery outcome for completion or failure-notification sends. */
export type CronDeliveryStatus = NonNullable<CronRunLogWireEntry["deliveryStatus"]>;

/** Transport evidence for a primary webhook, including an unacknowledged request. */
export type CronWebhookDeliveryOutcome = {
  status: "delivered" | "not-delivered" | "unknown";
  error?: string;
};

/** Delivery target snapshot recorded for audit/debug output. */
export type CronDeliveryTraceTarget = NonNullable<CronDeliveryTrace["intended"]>;

/** Message-tool target that already sent to the cron delivery destination. */
export type CronDeliveryTraceMessageTarget = NonNullable<
  CronDeliveryTrace["messageToolSentTo"]
>[number];

/** Trace of intended, resolved, and already-sent delivery decisions for one run. */
export type CronDeliveryTrace = NonNullable<CronRunLogWireEntry["delivery"]>;

/** Last failed-run notification delivery state stored on job state and run logs. */
export type CronFailureNotificationDelivery = NonNullable<
  CronRunLogWireEntry["failureNotificationDelivery"]
>;

/** Resolved delivery state recorded with a completed cron run. */
export type CronResolvedDeliveryState = CronFailureNotificationDelivery & {
  deliverySuppressionReason?: NormalizeReplySkipReason;
  failureNotification: CronFailureNotificationDelivery;
};

/** Human-readable delivery target preview for list/detail surfaces. */
export type CronDeliveryPreview = CronDeliveryPreviewWire;

/** Model/provider/usage telemetry attached to cron run results and logs. */
export type CronRunTelemetry = Pick<CronRunLogWireEntry, "model" | "provider" | "usage">;

/** Scheduler lifecycle event projected to Gateway clients and notification adapters. */
export type CronEvent = {
  /** Transient content-free facts from the selected failed agent attempt. */
  agentTerminal?: AgentTerminalSnapshot;
  jobId: string;
  action: "added" | "updated" | "removed" | "started" | "finished" | "scheduled";
  /** Snapshot of the job at the time of the event. Present for all actions where the job is accessible. */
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

/** Severity level for persisted cron run diagnostics. */
export type CronRunDiagnosticSeverity = CronRunDiagnostic["severity"];

/** Subsystem that produced a cron run diagnostic entry. */
export type CronRunDiagnosticSource = CronRunDiagnostic["source"];

/** Timestamped diagnostic entry preserved for cron run troubleshooting. */
export type CronRunDiagnostic = CronRunDiagnostics["entries"][number];

/** Bounded diagnostic bundle stored on the run outcome. */
export type CronRunDiagnostics = NonNullable<CronRunLogWireEntry["diagnostics"]>;

/** Explicit execution-error disposition used consistently by retry, history, and alerts. */
export type CronRunErrorClassification =
  | { kind: "reason"; reason: FailoverReason }
  /** No transient retry. A later occurrence may still run on schedule or after Enable. */
  | { kind: "permanent"; recovery?: "schedule" | "enable" }
  | { kind: "session-conflict" }
  | { kind: "transient-preflight" }
  /** Operator cancellation or lifecycle retirement, never an execution timeout. */
  | { kind: "aborted" };

/** Closed producer-authored facts allowed in operator-facing failure notifications. */
export type CronFailureNotificationDetail =
  | { kind: "invalid-target" }
  | { kind: "command-exit"; exitCode: number }
  | { kind: "command-timeout"; mode: "wall-clock" | "no-output" }
  | {
      kind: "script-failure";
      source: "payload" | "trigger";
      code: CronTriggerFailureCode;
    }
  | { kind: "human-owner-unavailable"; catalogUnavailable: boolean }
  /** A stuck-session recovery aborted the run for a known semantic cause (e.g. `blocked_tool_call`). */
  | { kind: "agent-stall"; classification: string };

/** Execution result used to author persisted state, run logs, and isolated turn results. */
export type CronRunOutcome = {
  /** Transient selected-attempt observations; omitted for other terminal owners. */
  agentTerminal?: AgentTerminalSnapshot;
  status: CronRunStatus;
  error?: string;
  /** True once agent execution begins; retries after this point can replay side effects. */
  executionStarted?: boolean;
  /** Admission deferral preserves the unstarted occurrence's scheduled slot. */
  admissionDeferred?: boolean;
  admissionDeferredReason?: "busy" | "active-hours";
  /** Lifecycle-owned restart fact; transient input to cron settlement, not a public event. */
  interruptedByRestart?: boolean;
  /** Optional classifier for execution errors to guide fallback behavior. */
  errorKind?: "delivery-target";
  errorClassification?: CronRunErrorClassification;
  /** Transient internal detail; never project into persisted or public cron events. */
  failureNotificationDetail?: CronFailureNotificationDetail;
  summary?: string;
  result?: AutomationResult;
  /** Producer-authored terminal reply fact without exposing reply text. */
  replyDisposition?: AgentRunTerminalReplySnapshot["disposition"];
  sessionId?: string;
  sessionKey?: string;
  diagnostics?: CronRunDiagnostics;
  /** Transient: the run was skipped because its parent conversation is gone; pause the job. */
  parentUnavailable?: CronParentUnavailable;
  /** Transient: the provider's stated reset for a rate-limited run; the next run waits for it. */
  rateLimitResetAt?: number;
};

/** Why a parent-linked job pauses before any session is created. */
export type CronParentUnavailable = {
  reason: "removed" | "archived" | "worktree-missing";
  parentSessionKey: string;
  worktreePath?: string;
};

export type CronRunDeliveryResult = {
  /** True after verified delivery, including a matching messaging-tool send. */
  delivered?: boolean;
  /** Delivery may have been attempted without a confirmed transport acknowledgment. */
  deliveryAttempted?: boolean;
  deliveryError?: string;
  deliverySuppressionReason?: NormalizeReplySkipReason;
  deliveryState?: CronResolvedDeliveryState;
  delivery?: CronDeliveryTrace;
};

export type CronTriggerEvalOutcome = {
  fired: boolean;
  stateChanged: boolean;
  state?: unknown;
};

export type CronJobExecutionResult = CronRunOutcome &
  CronRunTelemetry &
  CronRunDeliveryResult & {
    nextCheck?: CronNextCheckProposal;
    scriptStateChanged?: boolean;
    scriptState?: unknown;
    triggerEval?: CronTriggerEvalOutcome;
    scriptEvidence?: CronScriptEvidence;
  };

/**
 * What one agent run showed the script comparison: the instructions and tools it ran with and,
 * when its whole tool use was one `exec`, that call's arguments and the numbers it printed.
 */
export type CronScriptEvidence = {
  definition: string;
  reading?: { args: Record<string, unknown>; value: number };
};

/** One run's requested delay before the same paced job or one-shot continuation runs again. */
export type CronNextCheckProposal = {
  delayMs: number;
};

/** Embedded-agent execution phase names surfaced to cron watchdog progress. */
export type CronAgentExecutionPhase = EmbeddedAgentExecutionPhase;

/** Watchdog-visible execution metadata for an in-flight cron agent run. */
export type CronAgentExecutionStarted = {
  jobId: string;
  agentId?: string;
  sessionId?: string;
  sessionKey?: string;
  /** Invocation run id; every attempt registers its embedded handle under it. */
  runId?: string;
  /** True when this runner belongs to a later candidate in the same fallback chain. */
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

/** Watchdog update that requires the new execution phase. */
export type CronAgentExecutionPhaseUpdate = CronAgentExecutionStarted & {
  phase: CronAgentExecutionPhase;
};

/** Failure alert policy persisted on a cron job. */
export type CronFailureAlert = Exclude<NonNullable<CronJobWire["failureAlert"]>, false>;

/** Partial failure-alert update; null clears an inherited field override. */
export type CronFailureAlertPatch = {
  [K in keyof CronFailureAlert]?: CronFailureAlert[K] | null;
};

/** Payload variants cron can execute in main-session or detached modes. */
export type CronPayload =
  | Exclude<CronJobWire["payload"], { kind: "agentTurn" }>
  | (Extract<CronJobWire["payload"], { kind: "agentTurn" }> & CronExternalContent);

/** Partial payload update shape used by cron patch/edit flows. */
export type CronPayloadPatch =
  | Exclude<CronPayloadPatchWire, { kind: "agentTurn" }>
  | (Extract<CronPayloadPatchWire, { kind: "agentTurn" }> & CronExternalContent);

type CronPayloadPatchWire = NonNullable<CronUpdateParamsWire["patch"]["payload"]>;

type CronExternalContent = {
  /** Immutable external hook provenance for async dispatch. */
  externalContentSource?: HookExternalContentSource;
};

/** Mutable runtime state persisted beside the immutable cron job spec. */
// scheduleActivatedAtMs fences catch-up to slots belonging to the active schedule;
// edits must not invent missed work. Without activation, every computed slot is real.
// streamSourceIdentity survives child restarts but rotates atomically on
// disable/remove/replace, fencing same-schedule ABA admission.
export type CronJobState = Omit<
  CronJobWire["state"],
  "admissionDeferred" | "deliverySuppressionReason" | "lastStatus"
> & {
  admissionDeferred?: NonNullable<CronJobWire["state"]["admissionDeferred"]> & {
    /** Store-private first eligible time, retained across admission retries. */
    activeHoursEligibleAtMs?: number;
  };
  /** Exact startup catch-up slot protected from future-slot repair across restarts. */
  startupCatchupAtMs?: number;
  /** Exact paced completion slot protected from future-slot repair until consumed. */
  pacedNextRunAtMs?: number;
  /** Exact occurrence retained across a manual run; authored one-shots survive pause. */
  forcePreservedNextRunAtMs?: number;
  /** Store-private, monotonic launch attempts for a requester-admitted plugin command. */
  pluginCommandRuns?: number;
  /** Store-private restart continuity for a plugin command schedule; see its type. */
  pluginCommandBinding?: PluginCommandScheduleBinding;
  /** Durable pre-admission reservation. Cleared on restart without recording a run. */
  queuedAtMs?: number;
  /** Exact receipt awaiting scheduler reconciliation, even after execution authority closes. */
  runningReceiptId?: string;
  /** Receipt of the active run while its condition is still being evaluated; see the run queue. */
  conditionCheckReceiptId?: string;
  /** Receipt of an active run waiting for a slot after a condition or provider check. */
  runSlotWaitReceiptId?: string;
  /** Resolved provider, valid only with the wait receipt above. */
  runSlotWaitProvider?: string;
  /** Receipt that was granted a slot past the fixed floor. */
  extraRunSlotReceiptId?: string;
  /** Nonce for a committed schedule edit during the pending run. */
  runningScheduleChangeId?: string;
  /**
   * Unresolved recovery scope and last notified signature, when a failure notice was sent.
   * It lasts until the job succeeds. Stores from 2026.10 may still carry an unread `repair`
   * marker; the next notice or success drops it.
   */
  failureAlertIncident?: {
    signature?: string;
    scope: "run" | "trigger";
  };
  /** Fences notification settlement when multiple cycles share a timestamp. */
  lastFailureNotificationId?: string;
  /** Number of consecutive schedule computation errors. Auto-disables job after threshold. */
  scheduleErrorCount?: number;
  /** @deprecated Use lastRunStatus. */
  lastStatus?: "ok" | "error" | "skipped";
  /** Intentional non-delivery reason for the last run, when recorded by the dispatcher. */
  deliverySuppressionReason?: NormalizeReplySkipReason;
};

type CronTrigger = SchemaContract<NonNullable<CronJobWire["trigger"]>>;

/**
 * Closed failure taxonomy for trigger-script evaluation. Mirrors the code-mode
 * failure codes plus the trigger tool budget; trigger-script.ts asserts the
 * union stays in sync at compile time. Lives here (leaf module) so the cron
 * service contract never imports the agents runtime.
 */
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

/** Result union returned by the cron trigger-script evaluator. */
export type CronTriggerEvaluationResult =
  | { kind: "evaluated"; fire: boolean; message?: string; state?: unknown }
  | { kind: "error"; code: CronTriggerFailureCode; error: string };

/** Public cron job contract with spec fields and mutable run state. */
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
  /** Read-only execution placement derived from the stored stream target. */
  streamExecutionHost?: "gateway" | "sandbox";
  /** Public description of a stored payload, independent of the viewer. */
  payloadSource?: CronJobWire["payloadSource"];
  /** Human allowed to manage this automation; separate from its execution envelope. */
  ownerProfileId?: string;
  /** An offered handoff. It grants no right to run, edit, or use the recipient’s account. */
  pendingOwnerProfileId?: string;
  owner?: {
    agentId?: string;
    sessionKey?: string;
    /** Authenticated account that created this scheduled authority envelope. */
    accountId?: string;
  };
  /** Server-authored provenance for requester-scoped scheduled tool authority. */
  scheduledToolPolicy?: CronScheduledToolPolicy;
  trigger?: CronTrigger;
  state: CronJobState;
};

/** Store-only proof omitted from public Gateway results and the CronJob wire/type contract. */
export type CronToolsAllowProvenance =
  | {
      version: 1;
      source: "final-executable-surface";
      /** Store-private creator origin; missing legacy facts normalize to unknown. */
      callerOrigin?: CronScheduledToolCallerOrigin;
      channelRequester?: CronAuthenticatedChannelRequester;
    }
  | ({
      version: 1;
      source: "authenticated-requester";
    } & (
      | {
          /** Authenticated creator origin captured independently of the tool surface. */
          callerOrigin: CronScheduledToolCallerOrigin;
          channelRequester?: CronAuthenticatedChannelRequester;
        }
      | {
          callerOrigin?: never;
          channelRequester: CronAuthenticatedChannelRequester;
        }
    ));

/** Persisted row shape; public Gateway and wire contracts use CronJob. */
export type CronStoredJob = Omit<CronJob, "streamExecutionHost" | "payloadSource"> & {
  /** Preserve direct delivery after a chat move drops the last explicit failure topic. */
  directFailureAlert?: true;
  /** This script never runs under ambient scheduler authority, even after an ownership transfer. */
  requiresOperatorSource?: true;
  /** Immutable host-captured scheduled command invocation; never public create/patch input. */
  pluginCommand?: PluginCommandSchedule;
  /** Original authenticated source for a same-conversation continuation, never a public grant. */
  operatorSource?: {
    source: import("../gateway/operator-run-recovery-source.codec.js").RestartRecoveryOperatorSource;
    executionRevision: string;
  };
  /** A human transfer retired inference authority; only fresh capture clears this marker. */
  ownerTransferPending?: true;
  /** An accepted transfer resolves credentials in the receiving human's authorized context. */
  useTransferredOwnerAccount?: true;
  /** Captured inference owner; private and independent of scheduled tool authority. */
  inferenceBinding?: import("./inference-binding.js").CronInferenceBinding;
  /** New main-session events follow the chat; an absent source leaves legacy account repair in charge. */
  systemEventAccount?: "session";
  /** Creation-bound destination for isolated results when no external route exists. */
  sourceConversation?: {
    sessionKey: string;
    sessionId: string;
    lifecycleRevision?: string;
  };
  /** Original native process grant, independent of mutable payload authority; store-private. */
  streamOperatorSource?: import("./stream-operator-source.js").CronStreamOperatorSource;
  /** Trusted logical sandbox and original access basis, never public create/patch input. */
  streamSandbox?: CronStreamSandboxTarget;
  /** Immutable revisions inherited from the authorized creator session, never human mutation authority. */
  skillLibrarySelections?: SessionEntry["skillLibrarySelections"];
  /** Immutable creator provenance stamped by the trusted cron creation seam. */
  createdActor?: SessionCreatedActor;
  toolsAllowProvenance?: CronToolsAllowProvenance;
  toolsAllowExecTarget?: CronToolsAllowExecTarget;
  /** Exact expected pin for jobs created from a verified host-owned exec projection. */
  toolsAllowExecTargetRequirement?: CronToolsAllowExecTargetRequirement;
  /** Runtime-private authority omitted from public Gateway and wire contracts. */
  runtimeAuthority?: CronRuntimeAuthority;
  /** Authority was explicitly cleared and must be reauthorized before app reuse. */
  runtimeAuthorityRecoveryRequired?: true;
};

/** Versioned cron store file shape. */
export type CronStoreFile = {
  version: 1;
  jobs: CronStoredJob[];
};

type CronJobStateInput = Partial<
  Omit<
    CronJobState,
    | "lastMeaningfulResult"
    | "scriptOffer"
    | "autoDisabled"
    | "admissionDeferred"
    | "scheduleActivatedAtMs"
    | "oneShotEnded"
    | "streamSourceIdentity"
    | "sourceIdentity"
    | "runningReceiptId"
    | "conditionCheckReceiptId"
    | "runSlotWaitReceiptId"
    | "runSlotWaitProvider"
    | "extraRunSlotReceiptId"
    | "runningScheduleChangeId"
    | "pluginCommandRuns"
    | "pluginCommandBinding"
  >
>;

/** Create input accepted by cron APIs before id/timestamps/state are assigned. */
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
  /** Save a paused script copy with the authenticated creator's permissions. */
  activationPending?: true;
  /** Internal callers can reserve a durable id before creation; public cron.add omits this. */
  id?: string;
  state?: CronJobStateInput;
};

/** Patch input accepted by cron APIs without allowing immutable identity fields. */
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
  >
> & {
  displayName?: string | null;
  pacing?: CronPacing | null;
  activeHours?: CronActiveHours | null;
  idleOnly?: boolean | null;
  cyberAccessProgram?: CronJob["cyberAccessProgram"] | null;
  trigger?: CronTrigger | null;
  payload?: CronPayloadPatch;
  delivery?: CronDeliveryPatch;
  failureAlert?: CronFailureAlertPatch | false | null;
  state?: CronJobStateInput;
};
