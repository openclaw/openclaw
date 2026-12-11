import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { DEGENERATE_OUTPUT_ERROR_CODE } from "../llm/types.js";
import { plainTextProviderRejection } from "../shared/provider-rejection-text.js";
import { readProviderRunFailurePresentation } from "../shared/provider-run-failure-presentation.js";
import {
  formatRunFailurePresentationText,
  HARNESS_UPDATE_REQUIRED_CODE,
  SESSION_REFRESH_PRESENTATION,
  STATE_CONTENTION_PRESENTATION,
  type RunFailurePresentation,
} from "../shared/run-failure-notice.js";

export const STATE_CONTENTION_SUMMARY = formatRunFailurePresentationText(
  STATE_CONTENTION_PRESENTATION,
);
export const STATE_CONTENTION_DIAGNOSTIC = STATE_CONTENTION_PRESENTATION.details;

/** These are presentation facts, never permission to retry or publish a run. */
export function projectSessionRunFailurePresentation(params: {
  summary?: string;
  summaryAsTitle?: boolean;
  errorKind?: unknown;
  sessionRefreshRequired?: boolean;
  observation?: unknown;
  names?: { provider?: string; model?: string };
}): RunFailurePresentation | undefined {
  if (params.errorKind === "state_contention") {
    return STATE_CONTENTION_PRESENTATION;
  }
  if (params.sessionRefreshRequired) {
    return SESSION_REFRESH_PRESENTATION;
  }
  const observation = asOptionalRecord(params.observation);
  const harnessUpdate =
    (observation?.providerErrorCode ?? observation?.code) === HARNESS_UPDATE_REQUIRED_CODE;
  if (harnessUpdate) {
    return {
      title: "Harness update required",
      description:
        "This model needs a newer version of the harness. Start a new session for help updating it.",
      recoveries: ["start_new_session"],
    };
  }
  if (
    params.summary &&
    params.summaryAsTitle &&
    observation?.failoverReason !== "route_unavailable"
  ) {
    return {
      title: plainTextProviderRejection(params.summary),
    };
  }
  if (params.summary && observation?.providerErrorCode === DEGENERATE_OUTPUT_ERROR_CODE) {
    return { title: plainTextProviderRejection(params.summary).replace(/^⚠️ /u, "") };
  }
  return readProviderRunFailurePresentation(observation, { names: params.names });
}

export function renderManagedWorktreeFailureCopy(diagnostic: string): string | undefined {
  if (
    diagnostic === "Managed worktree binding changed." ||
    diagnostic === "Managed worktree binding source changed." ||
    diagnostic === "Worktree owner or binding changed; checkout preserved"
  ) {
    return "OpenClaw could not start this run because the managed worktree binding changed. Check the session's worktree before retrying.";
  }
  if (diagnostic.startsWith("managed worktree was removed: ")) {
    return "The managed worktree was removed before this run could start. Select an available worktree or create a new one.";
  }
  if (diagnostic.startsWith("managed worktree removal is in progress: ")) {
    return "The managed worktree is being removed. Wait for removal to finish, then select or create a worktree before retrying.";
  }
  if (diagnostic === "The worktree is in use; wait for its current run or publication to finish.") {
    return "The managed worktree is in use. Wait for its current run or publication to finish, then try again.";
  }
  if (
    diagnostic.startsWith(
      "managed worktree is unusable because its Git removal guard could not be acquired: ",
    )
  ) {
    return "OpenClaw could not lock the managed worktree. Repair its Git metadata or create a new worktree before retrying.";
  }
  return undefined;
}

/** Presentation is not replay authority. Only the direct typed failure is classified. */
export function resolveStateContentionPresentation(error: unknown) {
  return isSqliteLockError(error)
    ? {
        errorKind: "state_contention" as const,
        errorMessage: `${STATE_CONTENTION_SUMMARY}\n\n${STATE_CONTENTION_DIAGNOSTIC}`,
      }
    : undefined;
}
