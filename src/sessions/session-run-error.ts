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
import { isHostMissingReplyNoticeText } from "../agents/reply-completion.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  appendSessionTranscriptReport,
  type SessionTranscriptWriteScope,
} from "../config/sessions/session-accessor.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.sqlite-entry.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.sqlite-exact-read.js";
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
import { getRpcSource, listRpcSourceEntries } from "./session-controller.rpc-sources.js";
import { sanitizeSessionRunError, truncateSessionRunError } from "./session-run-error-format.js";
import {
  projectSessionRunFailurePresentation,
  renderManagedWorktreeFailureCopy,
  STATE_CONTENTION_SUMMARY,
} from "./session-run-error-presentation.js";

const RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE = "run-failed-before-reply";
const quietUnreadSessions = new Map<string, number>();

export function retainQuietUnreadSession(sessionKey: string): void {
  quietUnreadSessions.set(sessionKey, (quietUnreadSessions.get(sessionKey) ?? 0) + 1);
}

export function releaseQuietUnreadSession(sessionKey: string): void {
  const next = (quietUnreadSessions.get(sessionKey) ?? 1) - 1;
  if (next <= 0) {
    quietUnreadSessions.delete(sessionKey);
    return;
  }
  quietUnreadSessions.set(sessionKey, next);
}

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
  let appended = false;
  const noticeAt = Date.now();
  const result = await withSessionTranscriptWriteAssertion(
    params.target,
    () => params.assertCommitAllowed?.(),
    () =>
      appendSessionTranscriptReport(
        params.target,
        {
          kind: "custom",
          customTypes: [RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE],
          selectReport: (latest) => {
            params.assertCommitAllowed?.();
            if (isRecord(latest?.details) && latest.details.runId === runId) {
              return undefined;
            }
            appended = true;
            return report;
          },
        },
        { sessionEntryCurrent: params.sessionEntryCurrent },
      ),
  );
  if (!result.ok) {
    throw new Error(`Failed run notice could not be appended: ${result.error.code}`);
  }
  if (appended && report.display && isFailureNoticeUnreadVisible(params)) {
    await advanceUnreadActivityForFailureNotice(
      params.target,
      noticeAt,
      params.assertCommitAllowed,
    );
  }
}

function isFailureNoticeUnreadVisible(params: GatewaySessionRunFailure): boolean {
  if (
    params.preserveSessionActivity ||
    params.controlUiVisible === false ||
    (params.target.sessionKey !== undefined && quietUnreadSessions.has(params.target.sessionKey))
  ) {
    return false;
  }
  const runContext = getAgentRunContext(params.runId);
  if (
    runContext?.preserveSessionActivity ||
    runContext?.unreadVisible === false ||
    runContext?.isControlUiVisible === false ||
    runContext?.projectSessionMessages === false
  ) {
    return false;
  }
  const sources = listRpcSourceEntries().filter(
    ([sourceRunId, ref]) =>
      sourceRunId === params.runId ||
      ref.input.protocolRunId === params.runId ||
      ref.input.target?.sessionKey === params.target.sessionKey,
  );
  if (sources.some(([, ref]) => ref.adapter.unreadVisible === false)) {
    return false;
  }
  const source = getRpcSource(params.runId) ?? sources[0]?.[1];
  return source?.adapter.controlUiVisible !== false;
}

async function advanceUnreadActivityForFailureNotice(
  target: GatewaySessionRunFailure["target"],
  noticeAt: number,
  assertCommitAllowed?: () => void,
): Promise<void> {
  if (!target.sessionKey) {
    return;
  }
  const scope = {
    agentId: target.agentId,
    sessionKey: target.sessionKey,
    storePath: target.storePath,
    env: target.env,
  };
  let current;
  try {
    current = loadSessionEntryReadOnly(scope);
  } catch {
    return;
  }
  if (!current || current.sessionId !== target.sessionId || current.incognito) {
    return;
  }
  if (noticeAt <= (current.lastActivityAt ?? 0)) {
    return;
  }
  assertCommitAllowed?.();
  await patchSessionEntryCore(scope, () => ({ lastActivityAt: noticeAt }));
}
