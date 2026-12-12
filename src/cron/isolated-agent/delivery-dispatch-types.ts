import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { NormalizeReplySkipReason } from "../../auto-reply/reply/normalize-reply-skip-reason.js";
import type { CliDeps } from "../../cli/outbound-send-deps.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { TtsAutoMode } from "../../config/types.tts.js";
import type { SourceDeliveryOutcome } from "../../infra/outbound/source-delivery-plan.js";
import type { CronCompletionDeliveryFence } from "../delivery-attempt-fence.js";
import type { CronDeliveryPlan } from "../delivery-plan.js";
import type {
  CronDeliveryTrace,
  CronJob,
  CronResolvedDeliveryState,
  CronRunDiagnostics,
} from "../types.js";
import type { DeliveryTargetResolution } from "./delivery-target.js";
import type { CronLaneWaitCallback } from "./run.types.js";

export type SuccessfulCronDeliveryTarget = Extract<DeliveryTargetResolution, { ok: true }>;

export type DispatchCronDeliveryParams = {
  cfgWithAgentDefaults: OpenClawConfig;
  deps: CliDeps;
  job: CronJob;
  deliveryAttemptFence: CronCompletionDeliveryFence | null;
  agentId: string;
  agentSessionKey: string;
  sourceSessionKey?: string;
  sourceSessionGeneration?: { sessionId: string; lifecycleRevision: string | undefined };
  runSessionKey: string;
  sessionId: string;
  lifecycleRevision: string;
  sessionUpdatedAt: number;
  beforeSessionDelete?: () => void;
  runStartedAt: number;
  timeoutMs: number;
  resolvedDelivery: DeliveryTargetResolution;
  /** Preserve prepared intent instead of rereading job configuration after inference. */
  deliveryPlan: CronDeliveryPlan;
  deliveryRequested: boolean;
  /** Finalizer-owned execution status if delivery cannot recover a presentation warning. */
  undeliveredRunStatus: "ok" | "error";
  /** The execution already presents its own terminal reply in the settlement conversation. */
  executionReplyAlreadyVisible?: boolean;
  skipDelivery?: NormalizeReplySkipReason;
  spawnOnlyHandoff: boolean;
  sourceDeliveryOutcome: SourceDeliveryOutcome;
  deliveryBestEffort: boolean;
  deliveryPayloads: ReplyPayload[];
  synthesizedText?: string;
  ttsAuto?: TtsAutoMode;
  summary?: string;
  outputText?: string;
  abortSignal?: AbortSignal;
  /** Pauses the scheduler's job budget while the announce waits for its delivery chat. */
  onLaneWait?: CronLaneWaitCallback;
  isAborted: () => boolean;
  abortReason: () => string;
};

export type CronDeliveryDisposition =
  | { kind: "suppressed" | "pending" }
  | { kind: "error"; error: string; errorKind?: "delivery-target"; delivered?: false };

/** Mutable delivery-dispatch accumulator returned to the isolated cron runner. */
export type DispatchCronDeliveryState = {
  disposition?: CronDeliveryDisposition;
  deliveryState: CronResolvedDeliveryState;
  delivered?: boolean;
  deliveryAttempted: boolean;
  deliveryReceipts?: CronDeliveryTrace["receipts"];
  deliveryError?: string;
  deliverySuppressionReason?: NormalizeReplySkipReason;
  summary?: string;
  outputText?: string;
  synthesizedText?: string;
  deliveryPayloads: ReplyPayload[];
  diagnostics?: CronRunDiagnostics;
};
