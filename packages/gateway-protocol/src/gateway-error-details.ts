import type { Static } from "typebox";
import type { ClawHubRiskAcknowledgementRequiredErrorDetails } from "./clawhub-trust-error-details.js";
import {
  ErrorCodes,
  SETUP_ADMISSION_BUSY_ERROR_CODE,
  WIZARD_NOT_FOUND_ERROR_CODE,
} from "./gateway-error-codes.js";
import { MISSING_SCOPE_ERROR_CODE, type MissingScopeErrorDetails } from "./missing-scope-error.js";
import { asProtocolRecord } from "./protocol-value-normalization.js";
import type * as ErrorSchemas from "./schema/error-codes.js";

export {
  readClawHubRiskAcknowledgementRequiredError,
  type ClawHubRiskAcknowledgementRequiredErrorDetails,
} from "./clawhub-trust-error-details.js";
export { ErrorCodes, type ErrorCode } from "./gateway-error-codes.js";
export {
  readMissingScopeError,
  readMissingScopeErrorDetails,
  type MissingScopeErrorDetails,
} from "./missing-scope-error.js";

export const GATEWAY_ASSISTANT_ERROR_FALLBACK_TEXT =
  "The agent run failed before producing a reply.";

const CRON_JOB_NOT_FOUND = "CRON_JOB_NOT_FOUND";
const MCP_APP_VIEW_EXPIRED = "MCP_APP_VIEW_EXPIRED";
const GITHUB_PUBLICATION_SELECTION_REJECTED = "GITHUB_PUBLICATION_SELECTION_REJECTED";
const CLAWHUB_RISK_ACKNOWLEDGEMENT_REQUIRED = "CLAWHUB_RISK_ACKNOWLEDGEMENT_REQUIRED";
const TEMPLATE_REVIEW_REQUIRED = "TEMPLATE_REVIEW_REQUIRED";

export const GatewayErrorDetailCodes = {
  CRON_JOB_NOT_FOUND,
  MISSING_SCOPE: MISSING_SCOPE_ERROR_CODE,
  MCP_APP_VIEW_EXPIRED,
  OUTBOUND_DELIVERY_QUEUED: "OUTBOUND_DELIVERY_QUEUED",
  USER_PREFS_LIMIT_EXCEEDED: "USER_PREFS_LIMIT_EXCEEDED",
  ARCHIVED_SESSION_LABEL_IN_USE: "ARCHIVED_SESSION_LABEL_IN_USE",
  SESSION_COMPANION_BUSY: "SESSION_COMPANION_BUSY",
  PROJECT_CLONE_FAILED: "PROJECT_CLONE_FAILED",
  UNKNOWN_AGENT_ID: "UNKNOWN_AGENT_ID",
  WIZARD_NOT_FOUND: WIZARD_NOT_FOUND_ERROR_CODE,
  SETUP_ADMISSION_BUSY: SETUP_ADMISSION_BUSY_ERROR_CODE,
  GITHUB_PUBLICATION_SELECTION_REJECTED,
  SESSION_WORKSPACE_RECOVERY_REQUIRED: "SESSION_WORKSPACE_RECOVERY_REQUIRED",
  TASK_WORKTREE_SOURCE_REQUIRED: "TASK_WORKTREE_SOURCE_REQUIRED",
  TASK_HISTORY_PREVIEW_CAPACITY: "TASK_HISTORY_PREVIEW_CAPACITY",
  CLAWHUB_RISK_ACKNOWLEDGEMENT_REQUIRED,
  TEMPLATE_REVIEW_REQUIRED,
  PENDING_INPUT_NOT_RETIRED: "PENDING_INPUT_NOT_RETIRED",
  OPENCLAW_CONFIG_READONLY: "OPENCLAW_CONFIG_READONLY",
  SESSION_WORKTREE_UNAVAILABLE: "SESSION_WORKTREE_UNAVAILABLE",
} as const;

export type CronJobNotFoundErrorDetails = Static<
  typeof ErrorSchemas.CronJobNotFoundErrorDetailsSchema
>;

export type McpAppViewExpiredErrorDetails = Static<
  typeof ErrorSchemas.McpAppViewExpiredErrorDetailsSchema
>;

export type OutboundDeliveryQueuedErrorDetails = Static<
  typeof ErrorSchemas.OutboundDeliveryQueuedErrorDetailsSchema
>;

export type UserPrefsLimitExceededErrorDetails = Static<
  typeof ErrorSchemas.UserPrefsLimitExceededErrorDetailsSchema
>;

export type UnknownAgentIdErrorDetails = Static<
  typeof ErrorSchemas.UnknownAgentIdErrorDetailsSchema
>;

export type SetupAdmissionBusyErrorDetails = Static<
  typeof ErrorSchemas.SetupAdmissionBusyErrorDetailsSchema
>;

export type GitHubPublicationSelectionRejectedErrorDetails = Static<
  typeof ErrorSchemas.GitHubPublicationSelectionRejectedErrorDetailsSchema
>;

export type WizardNotFoundErrorDetails = Static<
  typeof ErrorSchemas.WizardNotFoundErrorDetailsSchema
>;

export type ProjectCloneFailureCause =
  | "invalid_url"
  | "auth_required"
  | "not_found"
  | "network"
  | "target_exists"
  | "clone_failed";

export type ProjectCloneErrorDetails = {
  code: typeof GatewayErrorDetailCodes.PROJECT_CLONE_FAILED;
  cause: ProjectCloneFailureCause;
};

export type SessionWorkspaceRecoveryRequiredErrorDetails = Static<
  typeof ErrorSchemas.SessionWorkspaceRecoveryRequiredErrorDetailsSchema
>;

export type TaskWorktreeSourceRequiredErrorDetails = Static<
  typeof ErrorSchemas.TaskWorktreeSourceRequiredErrorDetailsSchema
>;

export type TemplateReviewRequiredErrorDetails = Static<
  typeof ErrorSchemas.TemplateReviewRequiredErrorDetailsSchema
>;

export type PendingInputNotRetiredErrorDetails = Static<
  typeof ErrorSchemas.PendingInputNotRetiredErrorDetailsSchema
>;

export type SessionWorktreeUnavailableErrorDetails = Static<
  typeof ErrorSchemas.SessionWorktreeUnavailableErrorDetailsSchema
>;

export type GatewayErrorDetails =
  | CronJobNotFoundErrorDetails
  | MissingScopeErrorDetails
  | McpAppViewExpiredErrorDetails
  | OutboundDeliveryQueuedErrorDetails
  | UserPrefsLimitExceededErrorDetails
  | ProjectCloneErrorDetails
  | UnknownAgentIdErrorDetails
  | WizardNotFoundErrorDetails
  | SetupAdmissionBusyErrorDetails
  | GitHubPublicationSelectionRejectedErrorDetails
  | SessionWorkspaceRecoveryRequiredErrorDetails
  | TaskWorktreeSourceRequiredErrorDetails
  | ClawHubRiskAcknowledgementRequiredErrorDetails
  | TemplateReviewRequiredErrorDetails
  | PendingInputNotRetiredErrorDetails
  | SessionWorktreeUnavailableErrorDetails
  | { code: typeof GatewayErrorDetailCodes.TASK_HISTORY_PREVIEW_CAPACITY }
  | { code: typeof GatewayErrorDetailCodes.OPENCLAW_CONFIG_READONLY };

export function readTemplateReviewRequiredError(
  error: unknown,
): TemplateReviewRequiredErrorDetails | null {
  const record = asProtocolRecord(error);
  const details = asProtocolRecord(record?.details);
  return record?.code === ErrorCodes.INVALID_REQUEST &&
    details?.code === TEMPLATE_REVIEW_REQUIRED &&
    (details.kind === "plugin" || details.kind === "skill")
    ? { code: TEMPLATE_REVIEW_REQUIRED, kind: details.kind }
    : null;
}

export function readGitHubPublicationSelectionRejectedError(
  error: unknown,
): GitHubPublicationSelectionRejectedErrorDetails | null {
  const record = asProtocolRecord(error);
  const details = asProtocolRecord(record?.details);
  return record?.code === ErrorCodes.UNAVAILABLE &&
    details?.code === GITHUB_PUBLICATION_SELECTION_REJECTED &&
    Object.keys(details).length === 2 &&
    typeof details.idempotencyKey === "string" &&
    details.idempotencyKey.length > 0
    ? { code: details.code, idempotencyKey: details.idempotencyKey }
    : null;
}

export function readCronJobNotFoundError(error: unknown): CronJobNotFoundErrorDetails | null {
  const record = asProtocolRecord(error);
  const details = asProtocolRecord(record?.details);
  if (details?.code !== CRON_JOB_NOT_FOUND) {
    return null;
  }
  const jobId = typeof details.jobId === "string" ? details.jobId.trim() : "";
  return jobId ? { code: CRON_JOB_NOT_FOUND, jobId } : null;
}

export function readSessionWorktreeUnavailableError(
  error: unknown,
): SessionWorktreeUnavailableErrorDetails | null {
  const record = asProtocolRecord(error);
  const details = asProtocolRecord(record?.details);
  const availability = details?.availability;
  return record?.code === ErrorCodes.UNAVAILABLE &&
    details?.code === GatewayErrorDetailCodes.SESSION_WORKTREE_UNAVAILABLE &&
    (availability === "removed-snapshot" ||
      availability === "removed-fresh" ||
      availability === "unavailable")
    ? { code: GatewayErrorDetailCodes.SESSION_WORKTREE_UNAVAILABLE, availability }
    : null;
}

export function isMcpAppViewExpiredError(error: unknown): boolean {
  const record = asProtocolRecord(error);
  return asProtocolRecord(record?.details)?.code === MCP_APP_VIEW_EXPIRED;
}
