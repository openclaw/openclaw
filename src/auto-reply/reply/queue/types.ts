import type { MediaImageLayout } from "../../../agents/embedded-agent-runner/run/prompt-image-metadata.js";
import type { SteeringInboundContext } from "../../../agents/internal-runtime-context.js";
import type { PreparedCandidateModelProfile } from "../../../agents/model-profile.types.js";
import type {
  FollowupRun,
  ReplyOperationRunState,
} from "../../../sessions/session-controller.contracts.js";
import type { PersistedUserTurnMessage } from "../../../sessions/user-turn-input.types.js";
import type { DeliveryContext } from "../../../utils/delivery-context.types.js";
import type {
  GetReplyOptions,
  GroupHistorySnapshot,
  SourceReplyDeliveryMode,
} from "../../get-reply-options.types.js";
import type { HistoryEntry } from "../history.types.js";
import type { createReplyTurnRotationEvidence } from "../reply-turn-rotation.js";

export type { FollowupRun } from "../../../sessions/session-controller.contracts.js";
export type {
  QueuedFollowupReplyBatch,
  QueuedFollowupReplyDelivery,
} from "./followup-run-payload.types.js";
export type {
  QueueDropPolicy,
  QueueSettings,
  ResolveQueueSettingsParams,
  QueueDedupeMode,
  EnqueueFollowupRunOptions,
} from "./queue-settings.types.js";

export class FollowupRunDeferredError extends Error {
  constructor(message = "Follow-up run deferred") {
    super(message);
    this.name = "FollowupRunDeferredError";
  }
}

export function bindReplyOperationQueueDisposition(
  run: Pick<FollowupRun, "onQueueDisposition">,
  state: ReplyOperationRunState | undefined,
): void {
  const observe = run.onQueueDisposition;
  run.onQueueDisposition = (disposition) => {
    if (state) {
      state.followupQueueDisposition = disposition;
    }
    observe?.(disposition);
    if (state && (disposition !== "queue-cap-old" || state.admission?.status !== "accepted")) {
      state.admission = { status: "skipped", reason: "queue-cap" };
    }
  };
}

type QuietGroupRow = {
  line: string;
  senderIds: readonly string[];
  snapshot?: (
    readBody?: (entry: HistoryEntry) => string,
  ) => GroupHistorySnapshot["entries"][number];
  editable?: {
    entry: HistoryEntry;
    format: (body: string, captionInQuote?: boolean) => string | undefined;
  };
};
export type QueuedGroupHistory = Pick<
  NonNullable<GetReplyOptions["pendingGroupHistory"]>,
  "owner" | "key" | "includesSender" | "retainQueuedRows" | "capture"
> & {
  own: QuietGroupRow[];
  ownTruncated?: true;
  ownBlock?: string;
  replyTarget?: {
    entry: HistoryEntry;
    retainedEntry?: HistoryEntry;
    snapshot?: () => GroupHistorySnapshot["replyTarget"];
    original: string;
    renderEdit: () => { quote: string; historyWithoutCaption?: string } | undefined;
  };
  active?: { readBody: (entry: HistoryEntry) => string; close: () => void };
  spare: number;
  carried: QuietGroupRow[];
  truncated?: true;
  attached?: true;
};

export function bindQueuedGroupHistory(
  run: FollowupRun,
  history: QueuedGroupHistory | undefined,
): void {
  if (history) {
    Object.defineProperty(run, "pendingGroupHistory", { value: history });
  }
}

export type QueuedSteeringContext = SteeringInboundContext & {
  refreshQueuedMessage?: (
    prompt: string,
  ) => Promise<
    { prompt: string; transcriptPrompt: string; message: PersistedUserTurnMessage } | undefined
  >;
};

export type QueuedThreadStarter = {
  body: string;
  history?: boolean;
  label?: string;
  read: (signal: AbortSignal) => Promise<{ body: string | null; label?: string } | undefined>;
};

export type InternalFollowupRun = FollowupRun & {
  voiceTranscript?: string;
  restoredVoicePrompt?: true;
  turnAdoptionLifecycle?: FollowupRun["turnAdoptionLifecycle"] & {
    queuedThreadStarter?: QueuedThreadStarter;
    readQueuedReplyTarget?: () =>
      | {
          messageId: string;
          threadId?: string;
          replyToId?: string;
          promptThreadId?: string | number;
          timestamp?: number;
        }
      | undefined;
  };
  queuedRotationEvidence?: () => ReturnType<typeof createReplyTurnRotationEvidence>;
  refreshQueuedMessage?: QueuedSteeringContext["refreshQueuedMessage"];
  pendingGroupHistory?: QueuedGroupHistory;
  run: FollowupRun["run"] & { preparedModelProfile?: PreparedCandidateModelProfile };
  originatingDeliveryTo?: string;
  recoveryRoute?: DeliveryContext;
  groupParticipation?: {
    agentName?: string;
    replyToText?: string;
    promptComponentByMode?: Record<SourceReplyDeliveryMode, string>;
  };
  ambientOverflowContext?: {
    entries: Array<{ sequence: number; line: string }>;
    attached?: true;
  };
  currentTurnImagesPrepared?: true;
  mediaImageLayout?: MediaImageLayout;
};

export function isFollowupRunAborted(
  run: Pick<
    FollowupRun,
    "abortSignal" | "queueAbortSignal" | "operatorAuthority" | "controllerInput"
  >,
): boolean {
  return (
    (!run.controllerInput?.custody.cancellationRetired &&
      (run.abortSignal?.aborted === true || run.controllerInput?.abortSignal.aborted === true)) ||
    run.queueAbortSignal?.aborted === true ||
    run.operatorAuthority?.signal?.aborted === true
  );
}

export function resolveFollowupAbortSignal(
  run: Pick<
    FollowupRun,
    "abortSignal" | "queueAbortSignal" | "operatorAuthority" | "controllerInput"
  >,
): AbortSignal | undefined {
  const signals = [
    run.controllerInput?.custody.cancellationRetired ? undefined : run.abortSignal,
    run.controllerInput?.custody.cancellationRetired ? undefined : run.controllerInput?.abortSignal,
    run.queueAbortSignal,
    run.operatorAuthority?.signal,
  ].filter((signal): signal is AbortSignal => signal !== undefined);
  return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
}
