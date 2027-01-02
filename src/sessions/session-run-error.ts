import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { temporaryAuthorizationFailureKind } from "../../packages/agent-core/src/errors.js";
import {
  appendProviderErrorDetail,
  renderAssistantRequestFailureCopy,
  renderRecordedAssistantFailureCopy,
} from "../agents/failover/assistant-request-failure-copy.js";
import { TEMPORARY_AUTHORIZATION_COPY } from "../agents/failover/temporary-authorization-copy.js";
import { renderCodexAppServerFailureCopy } from "../agents/failover/user-copy.js";
import { isHostMissingReplyNoticeText, isSilentModelNotice } from "../agents/reply-completion.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  appendSessionTranscriptReport,
  type SessionTranscriptWriteScope,
} from "../config/sessions/session-accessor.js";
import type { CustomMessageReportAppend } from "../config/sessions/session-accessor.sqlite-transcript-reports.types.js";
import type { SessionEntryCurrentCheck } from "../config/sessions/session-entry-current.types.js";
import { withSessionTranscriptWriteAssertion } from "../config/sessions/transcript-write-context.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { classifyGatewayStorageFailure } from "../infra/sqlite-error-diagnostics.js";
import {
  formatProviderCyberPolicyText,
  isProviderRefusalNoticeText,
  PROVIDER_CYBER_POLICY_NOTICE,
} from "../shared/assistant-error-format.js";
import {
  ERROR_DETAILS_SEPARATOR,
  isProviderErrorDetailsEnabled,
  renderProviderErrorWithoutDetails,
  stripProviderErrorDetails,
} from "../shared/provider-run-failure-presentation.js";
import {
  HARNESS_UPDATE_REQUIRED_CODE,
  readRunFailureCause,
  RUN_FAILURE_FALLBACK_SUMMARY,
} from "../shared/run-failure-notice.js";
import { isSkillReadRecoveryMessage } from "../skills/skill-read-error.js";
import { sanitizeSessionRunError, truncateSessionRunError } from "./session-run-error-format.js";
import {
  projectSessionRunFailurePresentation,
  renderManagedWorktreeFailureCopy,
  STATE_CONTENTION_SUMMARY,
} from "./session-run-error-presentation.js";

const RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE = "run-failed-before-reply";

type GatewaySessionRunFailure = {
  target: SessionTranscriptWriteScope & { sessionId: string };
  runId: string;
  error: unknown;
  errorKind?: "state_contention";
  sessionRefreshRequired?: true;
  suppressErrorNotice?: boolean;
  notice?: string;
  summaryAsTitle?: true;
  desktopNotice?: string;
  errorObservation?: unknown;
  assertCommitAllowed?: () => void;
  sessionEntryCurrent?: SessionEntryCurrentCheck;
  controlUiVisible?: boolean;
  preserveSessionActivity?: true;
};

export async function recordGatewaySessionRunFailure(
  params: GatewaySessionRunFailure,
): Promise<void> {
  const { runId } = params;
  const storageFailure = classifyGatewayStorageFailure(params.error);
  const observation = isRecord(params.errorObservation) ? params.errorObservation : undefined;
  const keepProviderDetails = isProviderErrorDetailsEnabled(
    getRuntimeConfigSnapshot() ?? undefined,
    "history",
  );
  const cause = readRunFailureCause(params.errorObservation);
  const sanitized =
    sanitizeSessionRunError(
      keepProviderDetails
        ? params.error
        : cause
          ? renderProviderErrorWithoutDetails(formatErrorMessage(params.error), observation)
          : stripProviderErrorDetails(formatErrorMessage(params.error)),
    ) || "unknown error";
  const cyberPolicyNotice =
    formatProviderCyberPolicyText(observation?.providerErrorCode) ??
    (sanitized === PROVIDER_CYBER_POLICY_NOTICE ? sanitized : undefined);
  const error = truncateSessionRunError(sanitized, 512);
  const authKind =
    temporaryAuthorizationFailureKind(observation?.providerErrorCode) ??
    observation?.providerRuntimeFailureKind;
  const authNotice =
    authKind === "auth_unavailable" || authKind === "refresh_contention"
      ? TEMPORARY_AUTHORIZATION_COPY[authKind]
      : undefined;
  let content =
    params.errorKind === "state_contention"
      ? STATE_CONTENTION_SUMMARY
      : (params.notice ??
        renderAssistantRequestFailureCopy({ storageFailure }) ??
        renderManagedWorktreeFailureCopy(sanitized) ??
        cyberPolicyNotice ??
        (observation?.providerErrorCode === HARNESS_UPDATE_REQUIRED_CODE ||
        cause?.code === HARNESS_UPDATE_REQUIRED_CODE
          ? sanitized
          : undefined) ??
        renderCodexAppServerFailureCopy(sanitized) ??
        (isProviderRefusalNoticeText(sanitized)
          ? `Your request couldn't be completed: ${sanitized}`
          : undefined) ??
        (isHostMissingReplyNoticeText(sanitized) ? sanitized : undefined) ??
        (isSkillReadRecoveryMessage(sanitized.replace(/^⚠️ /u, "")) ? sanitized : undefined) ??
        authNotice ??
        renderRecordedAssistantFailureCopy(
          {
            errorMessage: sanitized,
            observedFailure: observation
              ? { code: observation.providerErrorCode, reason: observation.failoverReason }
              : undefined,
          },
          { includeRawFormatDetails: false },
        ) ??
        RUN_FAILURE_FALLBACK_SUMMARY);
  if (keepProviderDetails && !params.notice) {
    const detail = formatErrorMessage(params.error).split(ERROR_DETAILS_SEPARATOR)[1];
    content = appendProviderErrorDetail(content, detail, "timeout");
  }
  if (!keepProviderDetails) {
    content = stripProviderErrorDetails(content);
  }
  if (content === authNotice && cause?.failoverReason === "auth") {
    delete cause.failoverReason;
  }
  // A missing answer is not a failure: its own sentence is the card's title, as on channels.
  const summaryAsTitle =
    params.summaryAsTitle ||
    content === authNotice ||
    isHostMissingReplyNoticeText(content) ||
    isSilentModelNotice(content) ||
    (cyberPolicyNotice && !params.notice && !params.errorKind);
  // State contention already records a typed category. Persist only safe copy for
  // observations whose original diagnostics do not belong on the receipt.
  const names =
    cause?.failoverReason === "rate_limit" && cause.rateLimitResetAt === undefined
      ? await import("../agents/failure-display-names.js").then(({ resolveFailureDisplayNames }) =>
          resolveFailureDisplayNames({
            cfg: undefined,
            provider: cause.provider,
            model: cause.model,
          }),
        )
      : undefined;
  const presentation = !params.errorKind
    ? projectSessionRunFailurePresentation({
        summary: content,
        summaryAsTitle: Boolean(summaryAsTitle),
        sessionRefreshRequired: params.sessionRefreshRequired,
        observation: params.errorObservation,
        names,
      })
    : undefined;
  const report: CustomMessageReportAppend = {
    customType: RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE,
    content,
    display: params.suppressErrorNotice !== true,
    excludeFromContext: true,
    details: {
      runId,
      error,
      ...(summaryAsTitle ? { summaryAsTitle: true } : {}),
      ...(presentation ? { presentation } : {}),
      ...(params.desktopNotice
        ? {
            desktopNotice: keepProviderDetails
              ? params.desktopNotice
              : stripProviderErrorDetails(params.desktopNotice),
          }
        : {}),
      ...(params.errorKind ? { errorKind: params.errorKind } : {}),
      ...(cause ? { cause } : {}),
    },
  };
  const advanceUnreadActivity =
    report.display && isFailureNoticeUnreadVisible(params) ? (true as const) : undefined;
  const result = await withSessionTranscriptWriteAssertion(
    params.target,
    () => params.assertCommitAllowed?.(),
    () =>
      appendSessionTranscriptReport(
        params.target,
        {
          kind: "custom",
          customTypes: [RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE],
          customRunId: runId,
          selectReport: (latest) => {
            params.assertCommitAllowed?.();
            return isRecord(latest?.details) && latest.details.runId === runId ? undefined : report;
          },
        },
        {
          sessionEntryCurrent: params.sessionEntryCurrent,
          ...(advanceUnreadActivity ? { advanceUnreadActivity } : {}),
        },
      ),
  );
  if (!result.ok) {
    throw new Error(`Failed run notice could not be appended: ${result.error.code}`);
  }
}

function isFailureNoticeUnreadVisible(params: GatewaySessionRunFailure): boolean {
  if (params.preserveSessionActivity || params.controlUiVisible === false) {
    return false;
  }
  const runContext = getAgentRunContext(params.runId);
  return !(
    runContext?.preserveSessionActivity ||
    runContext?.unreadVisible === false ||
    runContext?.isControlUiVisible === false ||
    runContext?.projectSessionMessages === false
  );
}
