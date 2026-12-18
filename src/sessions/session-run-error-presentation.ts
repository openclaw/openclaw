import {
  collectNestedErrorCandidates,
  extractErrorCode,
  formatErrorMessage,
} from "@openclaw/normalization-core/error-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { renderStorageFailureSummary } from "../agents/failover/assistant-request-failure-copy.js";
import { SELECTED_AUTH_PROFILE_UNAVAILABLE_PRESENTATION } from "../agents/failover/selected-auth-profile-copy.js";
import { readTemporaryAuthorizationPresentation } from "../agents/failover/temporary-authorization-copy.js";
import { operatorRefusalGuidance } from "../gateway/operator-refusal.js";
import {
  MAX_RECONCILIATION_FILE_BYTES,
  OVERSIZED_WORKSPACE_FILE_ERROR_PREFIX,
  RECOVERABLE_WORKSPACE_FILE_SUFFIX,
} from "../gateway/worker-environments/workspace-inventory-limits.js";
import {
  classifyGatewayStorageFailure,
  isSqliteLockError,
} from "../infra/sqlite-error-diagnostics.js";
import { DEGENERATE_OUTPUT_ERROR_CODE } from "../llm/types.js";
import {
  formatProviderCyberPolicyText,
  isProviderRefusalNoticeText,
} from "../shared/assistant-error-format.js";
import { plainTextProviderRejection } from "../shared/provider-rejection-text.js";
import {
  HARNESS_UPDATE_PRESENTATION,
  readProviderRunFailurePresentation,
} from "../shared/provider-run-failure-presentation.js";
import { readStoredRequestFailureId } from "../shared/provider-run-failure-shape.js";
import {
  formatRunFailurePresentationText,
  HARNESS_UPDATE_REQUIRED_CODE,
  readRunFailureCause,
  requestedFailureRecoveries,
  SESSION_REFRESH_PRESENTATION,
  STATE_CONTENTION_PRESENTATION,
  type RunFailurePresentation,
} from "../shared/run-failure-notice.js";
import { SKILL_READ_RECOVERY_COPY } from "../skills/skill-read-error.js";

const managedWorktreeRecovery = {
  bindingChanged: {
    title: "OpenClaw could not start this run because the managed worktree binding changed.",
    description: "Check the session's worktree before retrying.",
  },
  removed: {
    title: "The managed worktree was removed before this run could start.",
    description: "Select an available worktree or create a new one.",
    requiresUserAction: true,
  },
  removing: {
    title: "The managed worktree is being removed.",
    description: "Wait for removal to finish, then select or create a worktree before retrying.",
    requiresUserAction: true,
  },
  inUse: {
    title: "The managed worktree is in use.",
    description: "Wait for its current run or publication to finish, then try again.",
  },
  lockFailed: {
    title: "OpenClaw could not lock the managed worktree.",
    description: "Repair its Git metadata or create a new worktree before retrying.",
    requiresUserAction: true,
  },
} satisfies Record<string, RunFailurePresentation>;

export const MANUAL_RUN_FAILURE_RECOVERY = {
  channelAccessEnded: {
    title: "OpenClaw did not start this request.",
    description: operatorRefusalGuidance("channel-access-ended"),
    requiresUserAction: true,
  },
  toolPolicy: {
    title: "The selected model cannot use the tools allowed in this chat.",
    description:
      "Choose a model from another provider, or ask an administrator to review this chat's tool settings.",
    recoveries: ["choose_model"],
  },
  retriesDisabled: {
    title: "Automatic retries are turned off for this chat.",
    description:
      "Choose another model, or ask an administrator to allow retries before continuing.",
    recoveries: ["choose_model"],
    requiresUserAction: true,
  },
  accountRemoved: {
    title: "The selected account was removed.",
    description: "Select a connected account or sign in again under Models, then retry.",
    recoveries: ["open_models"],
  },
} satisfies Record<string, RunFailurePresentation>;

const skillReadRecovery = Object.values(SKILL_READ_RECOVERY_COPY);
const hostRecoveryBySummary = new Map<string, RunFailurePresentation>([
  ...[
    SELECTED_AUTH_PROFILE_UNAVAILABLE_PRESENTATION,
    ...Object.values(managedWorktreeRecovery),
    ...skillReadRecovery,
  ].map((copy) => [formatRunFailurePresentationText(copy), copy] as const),
  ...skillReadRecovery.map(
    (copy) => [`⚠️ ${formatRunFailurePresentationText(copy)}`, copy] as const,
  ),
]);

export const STATE_CONTENTION_SUMMARY = formatRunFailurePresentationText(
  STATE_CONTENTION_PRESENTATION,
);
export const STATE_CONTENTION_DIAGNOSTIC = STATE_CONTENTION_PRESENTATION.details;

function readProviderRecoveryCandidates(
  observation: unknown,
  names?: { provider?: string; model?: string },
): RunFailurePresentation | undefined {
  const facts = asOptionalRecord(observation);
  const policyNotice = formatProviderCyberPolicyText(facts?.providerErrorCode ?? facts?.code);
  if (policyNotice) {
    return { title: policyNotice, requiresUserAction: true as const };
  }
  return readProviderRunFailurePresentation(observation, {
    names,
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
    ...(original?.requiresUserAction && { requiresUserAction: true as const }),
    recoveries:
      models && !recoveries.includes("open_models") ? [...recoveries, "open_models"] : recoveries,
  };
}

function recoverableWorkspaceFilePresentation(error: unknown) {
  const diagnostic = error === undefined || error === null ? undefined : formatErrorMessage(error);
  if (
    diagnostic &&
    (diagnostic.startsWith(OVERSIZED_WORKSPACE_FILE_ERROR_PREFIX) ||
      diagnostic.startsWith(`Error: ${OVERSIZED_WORKSPACE_FILE_ERROR_PREFIX}`)) &&
    diagnostic.endsWith(RECOVERABLE_WORKSPACE_FILE_SUFFIX)
  ) {
    return {
      title: `A workspace file exceeds the ${MAX_RECONCILIATION_FILE_BYTES / (1024 * 1024)} MiB limit.`,
      description:
        "Your pending workspace changes were preserved. Ask an administrator to recover the file, then retry this session.",
      requiresUserAction: true as const,
    };
  }
  return undefined;
}

/** These are presentation facts, never permission to retry or publish a run. */
export function projectSessionRunFailurePresentation(params: {
  error?: unknown;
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
  const liveSummary =
    params.error === undefined || params.error === null ? undefined : params.summary;
  if (
    params.summaryAsTitle &&
    (!stored ||
      (stored.title === params.summary &&
        !stored.description &&
        !stored.recoveries &&
        !stored.requiresUserAction &&
        !stored.details))
  ) {
    const temporary = readTemporaryAuthorizationPresentation(liveSummary);
    if (temporary) {
      return temporary;
    }
    if (
      (params.recoverLegacyActions || liveSummary !== undefined) &&
      params.summary &&
      !params.errorKind
    ) {
      const classified = readProviderRecoveryCandidates(params.observation);
      if (classified) {
        return {
          title: stored?.title ?? plainTextProviderRejection(params.summary),
          recoveries: classified.recoveries ?? [],
          ...(classified.requiresUserAction && { requiresUserAction: true as const }),
        };
      }
    }
  }
  if (stored) {
    const hostRecovery = liveSummary && hostRecoveryBySummary.get(liveSummary);
    return hostRecovery &&
      !readRunFailureCause(params.observation) &&
      stored.recoveries === undefined &&
      stored.requiresUserAction === undefined &&
      formatRunFailurePresentationText(stored) === formatRunFailurePresentationText(hostRecovery)
      ? hostRecovery
      : stored;
  }
  const storageFailure = classifyGatewayStorageFailure(params.error);
  if (
    storageFailure === "SQLITE_FULL" ||
    storageFailure === "SQLITE_READONLY" ||
    storageFailure === "SQLITE_IOERR" ||
    storageFailure === "storage-worker-memory"
  ) {
    const title = renderStorageFailureSummary(storageFailure);
    if (title) {
      return { title, requiresUserAction: true };
    }
  }
  const workspaceRecovery = recoverableWorkspaceFilePresentation(params.error);
  if (workspaceRecovery) {
    return workspaceRecovery;
  }
  if (
    collectNestedErrorCandidates(params.error).some((error) => {
      const code = extractErrorCode(error);
      return code === "EACCES" || code === "EPERM";
    })
  ) {
    return {
      title: "OpenClaw cannot access a required file or folder.",
      description:
        "Ask the administrator of the computer running OpenClaw to restore access, then try again.",
      requiresUserAction: true,
    };
  }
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
    return HARNESS_UPDATE_PRESENTATION;
  }
  const liveMessage =
    params.error === undefined || params.error === null
      ? undefined
      : formatErrorMessage(params.error);
  if (liveMessage && isProviderRefusalNoticeText(liveMessage)) {
    return { title: liveMessage, requiresUserAction: true };
  }
  if (liveSummary) {
    const hostRecovery = hostRecoveryBySummary.get(liveSummary);
    if (hostRecovery && !readRunFailureCause(observation)) {
      return hostRecovery;
    }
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
  return readProviderRecoveryCandidates(observation, params.names);
}

export function shouldSuppressSessionRunFailureNotice(
  params: Parameters<typeof projectSessionRunFailurePresentation>[0],
): boolean {
  const presentation = projectSessionRunFailurePresentation(params);
  const providerPresentation = readProviderRecoveryCandidates(params.observation);
  if (
    presentation?.requiresUserAction === true ||
    providerPresentation?.requiresUserAction === true
  ) {
    return false;
  }
  const observation = asOptionalRecord(params.observation);
  const providerFailure = readStoredRequestFailureId(
    observation?.failoverReason,
    observation?.providerErrorCode ?? observation?.code,
  );
  const recoveries =
    providerFailure === "rate_limit" || providerFailure === "overloaded"
      ? providerPresentation?.recoveries
      : (presentation?.recoveries ?? providerPresentation?.recoveries);
  return !recoveries?.some((recovery) => recovery !== "retry" && recovery !== "refresh");
}

export function renderManagedWorktreeFailureCopy(diagnostic: string): string | undefined {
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
