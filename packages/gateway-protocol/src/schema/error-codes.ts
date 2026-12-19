import { Type } from "typebox";
import {
  ErrorCodes,
  GatewayErrorDetailCodes,
  type ErrorCode,
  type MissingScopeErrorDetails,
} from "../gateway-error-details.js";
import { closedObject } from "./closed-object.js";
import type { ErrorShape } from "./frames.js";
import { NonEmptyString } from "./primitives.js";
import { stringLiteralUnion } from "./string-literal-union.js";

export {
  ErrorCodes,
  GatewayErrorDetailCodes,
  type CronJobNotFoundErrorDetails,
  type ErrorCode,
  type GatewayErrorDetails,
  type McpAppViewExpiredErrorDetails,
  type OutboundDeliveryQueuedErrorDetails,
  type MissingScopeErrorDetails,
  type UserPrefsLimitExceededErrorDetails,
  type ProjectCloneErrorDetails,
  type ProjectCloneFailureCause,
  type UnknownAgentIdErrorDetails,
  type WizardNotFoundErrorDetails,
  type SetupAdmissionBusyErrorDetails,
  type GitHubPublicationSelectionRejectedErrorDetails,
  type SessionWorkspaceRecoveryRequiredErrorDetails,
  type TaskWorktreeSourceRequiredErrorDetails,
  type ClawHubRiskAcknowledgementRequiredErrorDetails,
  type TemplateReviewRequiredErrorDetails,
  type SessionWorktreeUnavailableErrorDetails,
  readClawHubRiskAcknowledgementRequiredError,
  readTemplateReviewRequiredError,
  readSessionWorktreeUnavailableError,
  readGitHubPublicationSelectionRejectedError,
  readCronJobNotFoundError,
  isMcpAppViewExpiredError,
  readMissingScopeError,
  readMissingScopeErrorDetails,
} from "../gateway-error-details.js";

export const CronJobNotFoundErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.CRON_JOB_NOT_FOUND),
  jobId: NonEmptyString,
});

export const MissingScopeErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.MISSING_SCOPE),
  missingScope: NonEmptyString,
  requiredScopes: Type.Array(NonEmptyString, { minItems: 1 }),
});

export const McpAppViewExpiredErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.MCP_APP_VIEW_EXPIRED),
});

export const OutboundDeliveryQueuedErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.OUTBOUND_DELIVERY_QUEUED),
});

export const UserPrefsLimitExceededErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.USER_PREFS_LIMIT_EXCEEDED),
  limit: Type.Integer({ minimum: 1 }),
  currentCount: Type.Integer({ minimum: 0 }),
});

export const UnknownAgentIdErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.UNKNOWN_AGENT_ID),
  agentId: NonEmptyString,
});

export const SetupAdmissionBusyErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.SETUP_ADMISSION_BUSY),
});

export const GitHubPublicationSelectionRejectedErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.GITHUB_PUBLICATION_SELECTION_REJECTED),
  idempotencyKey: NonEmptyString,
});

export const WizardNotFoundErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.WIZARD_NOT_FOUND),
});

export const ProjectCloneErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.PROJECT_CLONE_FAILED),
  cause: Type.String({
    enum: ["invalid_url", "auth_required", "not_found", "network", "target_exists", "clone_failed"],
  }),
});

export const SessionWorkspaceRecoveryRequiredErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.SESSION_WORKSPACE_RECOVERY_REQUIRED),
  cause: Type.Literal("device_offline"),
  recoveryAction: Type.Literal("continue_on_gateway"),
  sessionId: NonEmptyString,
  source: closedObject({
    generation: Type.Integer({ minimum: 0 }),
    environmentId: NonEmptyString,
    ownerEpoch: Type.Integer({ minimum: 1 }),
  }),
});

export const TaskWorktreeSourceRequiredErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.TASK_WORKTREE_SOURCE_REQUIRED),
  cwd: NonEmptyString,
});

export const ClawHubRiskAcknowledgementRequiredErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.CLAWHUB_RISK_ACKNOWLEDGEMENT_REQUIRED),
  warning: NonEmptyString,
});

export const TemplateReviewRequiredErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.TEMPLATE_REVIEW_REQUIRED),
  kind: stringLiteralUnion(["plugin", "skill"]),
});

export const PendingInputNotRetiredErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.PENDING_INPUT_NOT_RETIRED),
  inputIds: Type.Array(NonEmptyString, { minItems: 1, maxItems: 100 }),
});

export const SessionWorktreeUnavailableErrorDetailsSchema = closedObject({
  code: Type.Literal(GatewayErrorDetailCodes.SESSION_WORKTREE_UNAVAILABLE),
  availability: stringLiteralUnion(["removed-snapshot", "removed-fresh", "unavailable"]),
});

export const GatewayErrorDetailsSchema = Type.Union([
  CronJobNotFoundErrorDetailsSchema,
  MissingScopeErrorDetailsSchema,
  McpAppViewExpiredErrorDetailsSchema,
  OutboundDeliveryQueuedErrorDetailsSchema,
  UserPrefsLimitExceededErrorDetailsSchema,
  ProjectCloneErrorDetailsSchema,
  UnknownAgentIdErrorDetailsSchema,
  WizardNotFoundErrorDetailsSchema,
  SetupAdmissionBusyErrorDetailsSchema,
  GitHubPublicationSelectionRejectedErrorDetailsSchema,
  SessionWorkspaceRecoveryRequiredErrorDetailsSchema,
  TaskWorktreeSourceRequiredErrorDetailsSchema,
  ClawHubRiskAcknowledgementRequiredErrorDetailsSchema,
  TemplateReviewRequiredErrorDetailsSchema,
  PendingInputNotRetiredErrorDetailsSchema,
  SessionWorktreeUnavailableErrorDetailsSchema,
  closedObject({ code: Type.Literal(GatewayErrorDetailCodes.TASK_HISTORY_PREVIEW_CAPACITY) }),
  closedObject({ code: Type.Literal(GatewayErrorDetailCodes.OPENCLAW_CONFIG_READONLY) }),
]);

export function errorShape(
  code: ErrorCode,
  message: string,
  opts?: { details?: unknown; retryable?: boolean; retryAfterMs?: number },
): ErrorShape {
  return {
    code,
    message,
    ...opts,
  };
}

export function buildMissingScopeErrorDetails(params: {
  missingScope: string;
  requiredScopes: readonly string[];
}): MissingScopeErrorDetails {
  const requiredScopes =
    params.requiredScopes.length > 0 ? [...params.requiredScopes] : [params.missingScope];
  return {
    code: GatewayErrorDetailCodes.MISSING_SCOPE,
    missingScope: params.missingScope,
    requiredScopes,
  };
}

export function missingScopeErrorShape(params: {
  missingScope: string;
  requiredScopes: readonly string[];
}): ErrorShape {
  const details = buildMissingScopeErrorDetails(params);
  return errorShape(ErrorCodes.FORBIDDEN, `missing scope: ${params.missingScope}`, { details });
}
