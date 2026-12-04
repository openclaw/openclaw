import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  renderAssistantRequestFailureCopy,
  renderRecordedAssistantFailureCopy,
} from "../agents/failover/assistant-request-failure-copy.js";
import { renderCodexAppServerFailureCopy } from "../agents/failover/user-copy.js";
import { isHostMissingReplyNoticeText } from "../agents/reply-completion.js";
import {
  appendSessionTranscriptReport,
  publishTranscriptUpdate,
  type SessionTranscriptWriteScope,
} from "../config/sessions/session-accessor.js";
import { applySessionEntryTargetOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { CustomMessageReportAppend } from "../config/sessions/session-accessor.sqlite-transcript-reports.types.js";
import type { SessionEntryCurrentCheck } from "../config/sessions/session-entry-current.types.js";
import type { CapturedSessionEntryReadSource } from "../config/sessions/session-entry-read-source.types.js";
import { withPreparedTranscriptCorrection } from "../config/sessions/session-transcript-correction.js";
import { withSessionTranscriptWriteAssertion } from "../config/sessions/transcript-write-context.js";
import { classifyGatewayStorageFailure } from "../infra/sqlite-error-diagnostics.js";
import {
  formatProviderCyberPolicyText,
  isProviderRefusalNoticeText,
  PROVIDER_CYBER_POLICY_NOTICE,
} from "../shared/assistant-error-format.js";
import { HARNESS_UPDATE_REQUIRED_CODE, readRunFailureCause } from "../shared/run-failure-notice.js";
import { sanitizeSessionRunError, truncateSessionRunError } from "./session-run-error-format.js";
import { STATE_CONTENTION_SUMMARY } from "./session-run-error-presentation.js";
import { readSessionTranscriptFailureRunId } from "./transcript-events.js";

const RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE = "run-failed-before-reply";

type GatewaySessionRunFailure = {
  target: SessionTranscriptWriteScope & { sessionId: string };
  runId: string;
  error: unknown;
  errorKind?: "state_contention";
  suppressErrorNotice?: boolean;
  /** Host-authored copy already shown to the requester; wins over error-derived copy. */
  notice?: string;
  summaryAsTitle?: true;
  /** Desktop-only presentation metadata; never replaces shared content. */
  desktopNotice?: string;
  /** Provider error observation; only its bounded provider, failover reason and code are kept. */
  errorObservation?: unknown;
  assertCommitAllowed?: () => void;
  sessionEntryCurrent?: SessionEntryCurrentCheck;
};

export async function recordGatewaySessionRunFailure(
  params: GatewaySessionRunFailure,
): Promise<void> {
  const { runId } = params;
  const storageFailure = classifyGatewayStorageFailure(params.error);
  const observedCode = isRecord(params.errorObservation)
    ? params.errorObservation.providerErrorCode
    : undefined;
  const sanitized = sanitizeSessionRunError(params.error) || "unknown error";
  const cyberPolicyNotice =
    formatProviderCyberPolicyText(observedCode) ??
    (sanitized === PROVIDER_CYBER_POLICY_NOTICE ? sanitized : undefined);
  const error = truncateSessionRunError(sanitized, 512);
  const cause = readRunFailureCause(params.errorObservation);
  const content =
    params.errorKind === "state_contention"
      ? STATE_CONTENTION_SUMMARY
      : (params.notice ??
        renderAssistantRequestFailureCopy({ storageFailure }) ??
        cyberPolicyNotice ??
        // A host-created update error's message is the instruction the user needs.
        (cause?.code === HARNESS_UPDATE_REQUIRED_CODE ? sanitized : undefined) ??
        renderCodexAppServerFailureCopy(sanitized) ??
        (isProviderRefusalNoticeText(sanitized)
          ? `Your request couldn't be completed: ${sanitized}`
          : undefined) ??
        (isHostMissingReplyNoticeText(sanitized) ? sanitized : undefined) ??
        renderRecordedAssistantFailureCopy(
          { errorMessage: sanitized },
          { includeRawFormatDetails: false },
        ) ??
        "Your request couldn't be completed.");
  const report: CustomMessageReportAppend = {
    customType: RUN_FAILED_BEFORE_REPLY_TRANSCRIPT_TYPE,
    content,
    display: params.suppressErrorNotice !== true,
    excludeFromContext: true,
    details: {
      runId,
      error,
      // A missing answer is not a failure: its own sentence is the card's title, as on channels.
      ...(params.summaryAsTitle ||
      isHostMissingReplyNoticeText(content) ||
      (cyberPolicyNotice && !params.notice && !params.errorKind)
        ? { summaryAsTitle: true }
        : {}),
      ...(params.desktopNotice ? { desktopNotice: params.desktopNotice } : {}),
      ...(params.errorKind ? { errorKind: params.errorKind } : {}),
      ...(cause ? { cause } : {}),
    },
  };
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
            return isRecord(latest?.details) && latest.details.runId === runId ? undefined : report;
          },
        },
        { sessionEntryCurrent: params.sessionEntryCurrent },
      ),
  );
  if (!result.ok) {
    throw new Error(`Failed run notice could not be appended: ${result.error.code}`);
  }
}

/** Amend the accepted report, never append a second notice or replay a terminal lifecycle. */
export async function amendGatewaySessionRunFailure(params: {
  target: SessionTranscriptWriteScope & {
    sessionId: string;
    sessionKey: string;
    storePath: string;
  };
  readSource?: CapturedSessionEntryReadSource;
  runId: string;
  afterSeq: number;
  notice: string;
  assertCurrent: () => void;
}): Promise<boolean> {
  const { target, runId, notice, readSource, assertCurrent } = params;
  return withSessionTranscriptWriteAssertion(target, assertCurrent, async () => {
    const messageId = await withPreparedTranscriptCorrection(
      target,
      async (transcript) => {
        const events = await transcript.readEvents();
        const index = events.findIndex(
          (event) => readSessionTranscriptFailureRunId(event) === runId,
        );
        const report = events[index];
        if (
          !isRecord(report) ||
          !isRecord(report.details) ||
          typeof report.id !== "string" ||
          report.display !== true
        ) {
          return;
        }
        const { desktopNotice: _oldCopy, ...details } = report.details;
        const corrected = {
          ...report,
          content: notice,
          details: { ...details, summaryAsTitle: true },
        };
        await transcript.replaceEvents(events.with(index, corrected));
        return transcript.generation ? report.id : undefined;
      },
      params.afterSeq,
    );
    if (!messageId) {
      return false;
    }
    await applySessionEntryTargetOperation(
      {
        agentId: target.agentId,
        storePath: target.storePath,
        readSource,
        target: { canonicalKey: target.sessionKey, storeKeys: [target.sessionKey] },
      },
      {
        kind: "fields",
        expected: {
          sessionId: target.sessionId,
          lifecycleRevision: target.expectedLifecycleRevision,
          ...target.expectedOwner,
          lastRunId: runId,
        },
        patch: { lastRunError: notice },
      },
      {
        result: "none",
        preserveActivity: true,
        skipMaintenance: true,
        workerGuard: { source: assertCurrent },
      },
    );
    await publishTranscriptUpdate(target, { messageId }, readSource);
    return true;
  });
}
