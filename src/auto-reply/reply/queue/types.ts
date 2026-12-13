import type { MediaImageLayout } from "../../../agents/embedded-agent-runner/run/prompt-image-metadata.js";
import type { PreparedCandidateModelProfile } from "../../../agents/model-profile.types.js";
import type {
  FollowupRun,
  ReplyOperationRunState,
} from "../../../sessions/session-controller.contracts.js";
import type { GetReplyOptions, SourceReplyDeliveryMode } from "../../get-reply-options.types.js";
import type { HistoryEntry } from "../history.types.js";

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
  editable?: { entry: HistoryEntry; format: (body: string) => string | undefined };
};
export type QueuedGroupHistory = Pick<
  NonNullable<GetReplyOptions["pendingGroupHistory"]>,
  "owner" | "key" | "includesSender" | "retainQueuedRows"
> & {
  own: QuietGroupRow[];
  ownBlock?: string;
  active?: { readBody: (entry: HistoryEntry) => string; close: () => void };
  spare: number;
  carried: QuietGroupRow[];
  truncated?: true;
  attached?: true;
};

export type PendingGroupHistory = QueuedGroupHistory | (() => Map<string, string>);

export function bindQueuedGroupHistory(
  run: FollowupRun,
  history: PendingGroupHistory | undefined,
): void {
  if (history) {
    Object.defineProperty(
      run,
      typeof history === "function" ? "readHistoryEdits" : "pendingGroupHistory",
      { value: history },
    );
  }
}

export type InternalFollowupRun = FollowupRun & {
  pendingGroupHistory?: QueuedGroupHistory;
  readHistoryEdits?: () => Map<string, string>;
  run: FollowupRun["run"] & { preparedModelProfile?: PreparedCandidateModelProfile };
  originatingDeliveryTo?: string;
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
