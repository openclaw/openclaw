import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { plainTextProviderRejection } from "./provider-rejection-text.js";
import { CLAUDE_FIVE_HOUR_LIMIT_CODE, OVERRIDE_CODES } from "./provider-run-failure-shape.js";

export const RUN_FAILURE_FALLBACK_SUMMARY = "Your request couldn't be completed.";

export const HARNESS_UPDATE_REQUIRED_CODE = "harness_update_required";

export type RunFailureCause = {
  provider: string;
  model?: string;
  failoverReason?: string;
  providerRuntimeFailureKind?: "connection" | "dns" | "interrupted";
  httpStatus?: number;
  /** Absolute provider retry deadline in Unix milliseconds. */
  rateLimitResetAt?: number;
  code?:
    | typeof HARNESS_UPDATE_REQUIRED_CODE
    | typeof CLAUDE_FIVE_HOUR_LIMIT_CODE
    | (typeof OVERRIDE_CODES)[number];
};

const RUN_FAILURE_RECOVERIES = [
  "retry",
  "open_models",
  "choose_model",
  "start_new_session",
  "refresh",
] as const;

export type RunFailureRecovery = (typeof RUN_FAILURE_RECOVERIES)[number];

export type RunFailurePresentation = {
  title: string;
  description?: string;
  /** Candidate actions. The surface still decides which actions are available. */
  recoveries?: readonly RunFailureRecovery[];
  /** Optional, explicitly public disclosure. Never a raw error observation. */
  details?: string;
};

export const SESSION_REFRESH_PRESENTATION: RunFailurePresentation = {
  title: "Your message didn't run because the conversation changed.",
  description: "Refresh the conversation, then send it again.",
  recoveries: ["refresh"],
};

// Also used by legacy recipients that read a single error string.
export const SESSION_REFRESH_GUIDANCE = formatRunFailurePresentationText(
  SESSION_REFRESH_PRESENTATION,
);

export const RUNNER_OFFLINE_PRESENTATION = {
  title: "The device runner is offline.",
  description: "Reconnect it, retry later, or bring the session back to this gateway.",
  recoveries: ["retry"],
} satisfies RunFailurePresentation;

export const HISTORY_SUMMARY_FAILED_PRESENTATION = {
  title: "OpenClaw couldn't summarize this chat's older messages.",
  description:
    "It needs that summary before it can continue. Your chat history is saved. Send /compact, then try again.",
  recoveries: ["retry"],
} satisfies RunFailurePresentation;

export const HISTORY_SUMMARY_FAILED_MESSAGE = formatRunFailurePresentationText(
  HISTORY_SUMMARY_FAILED_PRESENTATION,
);

const MODEL_SETTINGS_CHANGED_PRESENTATION = {
  title: "Model settings changed during this reply.",
  description: "Check what finished before retrying.",
  recoveries: ["retry"],
} satisfies RunFailurePresentation;

export const MODEL_SETTINGS_CHANGED_FAILURE_TEXT = formatRunFailurePresentationText(
  MODEL_SETTINGS_CHANGED_PRESENTATION,
);

export const STATE_CONTENTION_PRESENTATION = {
  title: "Your request was interrupted while the server was busy.",
  description: "Check its status before trying again.",
  recoveries: ["refresh"],
  details:
    "SQLite transaction admission remained busy. Execution may have occurred; check the recorded outcome before resending.",
} satisfies RunFailurePresentation;

export type RunFailureNotice = {
  runId: string;
  summary: string;
  summaryAsTitle?: true;
  cause?: RunFailureCause;
  presentation?: RunFailurePresentation;
};

export function requestedFailureRecoveries(
  presentation: RunFailurePresentation | undefined,
): readonly RunFailureRecovery[] {
  return presentation ? (presentation.recoveries ?? []) : ["retry"];
}

export function formatRunFailurePresentationText(presentation: RunFailurePresentation): string {
  return presentation.description
    ? `${presentation.title} ${presentation.description}`
    : presentation.title;
}

export function readRunFailurePresentation(value: unknown): RunFailurePresentation | undefined {
  const record = asOptionalRecord(value);
  const title = typeof record?.title === "string" ? record.title.trim() : undefined;
  if (!title) {
    return undefined;
  }
  const description =
    typeof record?.description === "string" ? record.description.trim() : undefined;
  const details = typeof record?.details === "string" ? record.details.trim() : undefined;
  const actions = record?.recoveries;
  const recoveries = new Set<RunFailureRecovery>();
  if (Array.isArray(actions)) {
    for (const action of actions) {
      const known = RUN_FAILURE_RECOVERIES.find((candidate) => candidate === action);
      if (known) {
        recoveries.add(known);
      }
    }
  }
  return {
    title,
    ...(description && { description }),
    ...((recoveries.size > 0 || (Array.isArray(actions) && actions.length === 0)) && {
      recoveries: [...recoveries],
    }),
    ...(details && { details }),
  };
}

// Route ids and failover reason codes are short identifiers, not diagnostic text.
const readCauseField = (value: unknown) =>
  typeof value === "string" && value.length <= 120 ? value.trim() || undefined : undefined;

/**
 * Keeps bounded recovery facts from the terminal observation or stored cause,
 * never an arbitrary diagnostic or upstream code.
 */
export function readRunFailureCause(value: unknown): RunFailureCause | undefined {
  const source = asOptionalRecord(value);
  const provider = readCauseField(source?.provider);
  const model = readCauseField(source?.model);
  const failoverReason = readCauseField(source?.failoverReason);
  const rateLimitResetAt = asDateTimestampMs(source?.rateLimitResetAt);
  const httpStatus =
    typeof source?.httpStatus === "number" &&
    Number.isInteger(source.httpStatus) &&
    source.httpStatus >= 400 &&
    source.httpStatus <= 599
      ? source.httpStatus
      : undefined;
  const providerRuntimeFailureKind =
    source?.providerRuntimeFailureKind === "connection" ||
    source?.providerRuntimeFailureKind === "dns" ||
    source?.providerRuntimeFailureKind === "interrupted"
      ? source.providerRuntimeFailureKind
      : undefined;
  const code =
    source?.code === HARNESS_UPDATE_REQUIRED_CODE ||
    source?.providerErrorCode === HARNESS_UPDATE_REQUIRED_CODE
      ? HARNESS_UPDATE_REQUIRED_CODE
      : provider === "claude-cli" &&
          failoverReason === "rate_limit" &&
          (source?.code === CLAUDE_FIVE_HOUR_LIMIT_CODE ||
            source?.providerErrorCode === CLAUDE_FIVE_HOUR_LIMIT_CODE)
        ? CLAUDE_FIVE_HOUR_LIMIT_CODE
        : OVERRIDE_CODES.find(
            (candidate) => candidate === source?.code || candidate === source?.providerErrorCode,
          );
  return provider
    ? {
        provider,
        ...(model && { model }),
        ...(failoverReason && { failoverReason }),
        ...(providerRuntimeFailureKind && { providerRuntimeFailureKind }),
        ...(providerRuntimeFailureKind && httpStatus !== undefined && { httpStatus }),
        ...(failoverReason === "rate_limit" &&
        rateLimitResetAt !== undefined &&
        rateLimitResetAt > 0
          ? { rateLimitResetAt }
          : {}),
        ...(code && { code }),
      }
    : undefined;
}

export function readRunFailureNotice(
  message: unknown,
  options?: { audience: "desktop" },
): RunFailureNotice | undefined {
  const notice = asOptionalRecord(asOptionalRecord(message)?.openclawRunError);
  if (
    typeof notice?.runId !== "string" ||
    !notice.runId.trim() ||
    typeof notice.summary !== "string" ||
    !notice.summary.trim()
  ) {
    return undefined;
  }
  const cause = readRunFailureCause(notice.cause);
  const desktop = options?.audience === "desktop";
  const desktopSummary =
    typeof notice.desktopSummary === "string" && notice.desktopSummary.trim()
      ? notice.desktopSummary
      : undefined;
  const summary = desktop
    ? (desktopSummary ?? plainTextProviderRejection(notice.summary))
    : notice.summary;
  const presentation =
    readRunFailurePresentation(notice.presentation) ??
    (notice.summary === `⚠️ ${MODEL_SETTINGS_CHANGED_FAILURE_TEXT}`
      ? MODEL_SETTINGS_CHANGED_PRESENTATION
      : undefined);
  return {
    runId: notice.runId,
    summary,
    // The receipt owner can explicitly supply a curated, desktop-only title.
    ...(notice.summaryAsTitle === true || (desktop && desktopSummary)
      ? { summaryAsTitle: true }
      : {}),
    ...(cause ? { cause } : {}),
    ...(presentation && {
      presentation:
        desktop && desktopSummary ? { ...presentation, title: desktopSummary } : presentation,
    }),
  };
}
