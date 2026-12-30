import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { SELECTED_AUTH_PROFILE_UNAVAILABLE_PRESENTATION } from "../agents/failover/selected-auth-profile-copy.js";
import { readTemporaryAuthorizationPresentation } from "../agents/failover/temporary-authorization-copy.js";
import { worktreeSourceFailures } from "../agents/worktrees/source-inspection-failures.js";
import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { DEGENERATE_OUTPUT_ERROR_CODE } from "../llm/types.js";
import { plainTextProviderRejection } from "../shared/provider-rejection-text.js";
import {
  ERROR_DETAILS_HINT,
  HARNESS_UPDATE_PRESENTATION,
  readProviderRunFailurePresentation,
  refusedProviderRoutePresentation,
} from "../shared/provider-run-failure-presentation.js";
import {
  formatRunFailurePresentationText,
  HARNESS_UPDATE_REQUIRED_CODE,
  HISTORY_SUMMARY_FAILED_MESSAGE,
  HISTORY_SUMMARY_FAILED_PRESENTATION,
  readRunFailureCause,
  requestedFailureRecoveries,
  RUNNER_OFFLINE_PRESENTATION,
  SESSION_REFRESH_PRESENTATION,
  STATE_CONTENTION_PRESENTATION,
  UNCONFIRMED_DISK_FULL_MESSAGE,
  UNCONFIRMED_DISK_FULL_PRESENTATION,
  type RunFailurePresentation,
} from "../shared/run-failure-notice.js";
import { SKILL_READ_RECOVERY_COPY } from "../skills/skill-read-error.js";

const managedWorktreeRecovery = {
  inspectionTimeout: {
    ...worktreeSourceFailures.inspectionTimeout,
    description: "Wait for disk activity to settle, then retry in this session.",
  },
  unavailableMetadata: worktreeSourceFailures.unavailableMetadata,
  bindingChanged: {
    title: "OpenClaw could not start this run because the managed worktree binding changed.",
    description: "Check the session's worktree before retrying.",
  },
  removed: {
    title: "The managed worktree was removed before this run could start.",
    description: "Select an available worktree or create a new one.",
  },
  removing: {
    title: "The managed worktree is being removed.",
    description: "Wait for removal to finish, then select or create a worktree before retrying.",
  },
  inUse: {
    title: "The managed worktree is in use.",
    description: "Wait for its current run or publication to finish, then try again.",
  },
  lockFailed: {
    title: "OpenClaw could not lock the managed worktree.",
    description: "Repair its Git metadata or create a new worktree before retrying.",
  },
} satisfies Record<string, RunFailurePresentation>;

const skillReadRecovery = Object.values(SKILL_READ_RECOVERY_COPY);
const hostRecoveryBySummary = new Map<string, RunFailurePresentation>([
  ...[
    SELECTED_AUTH_PROFILE_UNAVAILABLE_PRESENTATION,
    ...Object.values(managedWorktreeRecovery),
    ...skillReadRecovery,
  ].map((copy) => [formatRunFailurePresentationText(copy), copy] as const),
  ...[RUNNER_OFFLINE_PRESENTATION, ...skillReadRecovery].map(
    (copy) => [`⚠️ ${formatRunFailurePresentationText(copy)}`, copy] as const,
  ),
  [`⚠️ ${UNCONFIRMED_DISK_FULL_MESSAGE}`, UNCONFIRMED_DISK_FULL_PRESENTATION],
  [`⚠️ ${UNCONFIRMED_DISK_FULL_MESSAGE} ${ERROR_DETAILS_HINT}`, UNCONFIRMED_DISK_FULL_PRESENTATION],
]);

export const STATE_CONTENTION_SUMMARY = formatRunFailurePresentationText(
  STATE_CONTENTION_PRESENTATION,
);
export const STATE_CONTENTION_DIAGNOSTIC = STATE_CONTENTION_PRESENTATION.details;

function readProviderRecoveryCandidates(observation: unknown) {
  return readProviderRunFailurePresentation(observation, {
    openModelsAvailable: () => true,
    chooseModelAvailable: true,
  });
}

export function rewriteSessionRunFailurePresentation(
  title: string,
  original: RunFailurePresentation | undefined,
  observation: unknown,
): RunFailurePresentation {
  const recoveries = requestedFailureRecoveries(original);
  const models = readProviderRecoveryCandidates(observation)?.recoveries?.includes("open_models");
  return {
    title,
    recoveries:
      models && !recoveries.includes("open_models") ? [...recoveries, "open_models"] : recoveries,
  };
}

/** These are presentation facts, never permission to retry or publish a run. */
export function projectSessionRunFailurePresentation(params: {
  summary?: string;
  summaryAsTitle?: boolean;
  storedPresentation?: RunFailurePresentation;
  recoverLegacyActions?: boolean;
  errorKind?: unknown;
  sessionRefreshRequired?: boolean;
  observation?: unknown;
  names?: { provider?: string; model?: string };
}): RunFailurePresentation | undefined {
  const stored = params.storedPresentation;
  const observation = asOptionalRecord(params.observation);
  if (params.summaryAsTitle && observation?.failoverReason === "route_unavailable") {
    const refused = refusedProviderRoutePresentation(observation.provider);
    if (refused && params.summary === formatRunFailurePresentationText(refused)) {
      return refused;
    }
  }
  if (
    params.summaryAsTitle &&
    (!stored ||
      (stored.title === params.summary &&
        !stored.description &&
        !stored.recoveries &&
        !stored.details))
  ) {
    const temporary = readTemporaryAuthorizationPresentation(params.summary);
    if (temporary) {
      return temporary;
    }
    if (params.recoverLegacyActions && params.summary && !params.errorKind) {
      const classified = readProviderRecoveryCandidates(params.observation);
      if (classified) {
        return {
          title: stored?.title ?? plainTextProviderRejection(params.summary),
          recoveries: classified.recoveries ?? [],
        };
      }
    }
  }
  if (stored) {
    return stored;
  }
  if (params.errorKind === "state_contention") {
    return STATE_CONTENTION_PRESENTATION;
  }
  if (params.sessionRefreshRequired) {
    return SESSION_REFRESH_PRESENTATION;
  }
  const harnessUpdate =
    (observation?.providerErrorCode ?? observation?.code) === HARNESS_UPDATE_REQUIRED_CODE;
  if (harnessUpdate) {
    return HARNESS_UPDATE_PRESENTATION;
  }
  if (params.summary?.replace(/^⚠️ /u, "") === HISTORY_SUMMARY_FAILED_MESSAGE) {
    return HISTORY_SUMMARY_FAILED_PRESENTATION;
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
  if (params.summary && !params.summaryAsTitle) {
    const hostRecovery =
      hostRecoveryBySummary.get(params.summary) ??
      readSessionWorktreeFailurePresentation(params.summary);
    if (hostRecovery && !readRunFailureCause(observation)) {
      return hostRecovery;
    }
  }
  return readProviderRunFailurePresentation(observation, { names: params.names });
}

function readSessionWorktreeFailurePresentation(text: string): RunFailurePresentation | undefined {
  const [, title, description] =
    /^((?:Session ".{1,40}": its|This session's) worktree (?:was removed(?: and could not be restored)?|storage is temporarily unavailable)\.) (\S.*)$/su.exec(
      text,
    ) ?? [];
  return title && description ? { title, description } : undefined;
}

export function renderManagedWorktreeFailureCopy(diagnostic: string): string | undefined {
  if (readSessionWorktreeFailurePresentation(diagnostic)) {
    return diagnostic;
  }
  const sourceFailure = diagnostic.replace(/^Error: /u, "");
  if (
    sourceFailure === formatRunFailurePresentationText(worktreeSourceFailures.inspectionTimeout)
  ) {
    return formatRunFailurePresentationText(managedWorktreeRecovery.inspectionTimeout);
  }
  if (
    sourceFailure === formatRunFailurePresentationText(worktreeSourceFailures.unavailableMetadata)
  ) {
    return sourceFailure;
  }
  if (
    diagnostic === "Managed worktree binding changed." ||
    diagnostic === "Managed worktree binding source changed." ||
    diagnostic === "Worktree owner or binding changed; checkout preserved"
  ) {
    return formatRunFailurePresentationText(managedWorktreeRecovery.bindingChanged);
  }
  if (diagnostic.startsWith("managed worktree was removed: ")) {
    return formatRunFailurePresentationText(managedWorktreeRecovery.removed);
  }
  if (diagnostic.startsWith("managed worktree removal is in progress: ")) {
    return formatRunFailurePresentationText(managedWorktreeRecovery.removing);
  }
  if (diagnostic === "The worktree is in use; wait for its current run or publication to finish.") {
    return formatRunFailurePresentationText(managedWorktreeRecovery.inUse);
  }
  if (
    diagnostic.startsWith(
      "managed worktree is unusable because its Git removal guard could not be acquired: ",
    )
  ) {
    return formatRunFailurePresentationText(managedWorktreeRecovery.lockFailed);
  }
  return undefined;
}

export function resolveStateContentionPresentation(error: unknown) {
  return isSqliteLockError(error)
    ? {
        errorKind: "state_contention" as const,
        errorMessage: `${STATE_CONTENTION_SUMMARY}\n\n${STATE_CONTENTION_DIAGNOSTIC}`,
      }
    : undefined;
}
