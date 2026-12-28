import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { readModelProfileReport } from "../../system-prompt-profile-report.js";
import { copyCoreTtsAttemptResultProvenance } from "../../tools/tts-tool-result-provenance.js";
import { hasOutboundDeliveryEvidence } from "../delivery-evidence.js";
import type { ToolSummaryTrace } from "../types.js";
import type { EmbeddedRunAttemptWithReceiptEvidence } from "./attempt-result.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

export function normalizeEmbeddedRunAttemptResult(
  attempt: EmbeddedRunAttemptWithReceiptEvidence,
): EmbeddedRunAttemptWithReceiptEvidence {
  const runtimeContinuationReplayMetadata =
    attempt.runtimeContinuationStarted === true
      ? { hadPotentialSideEffects: true, replaySafe: false }
      : undefined;
  const normalized = copyCoreTtsAttemptResultProvenance(attempt, {
    ...attempt,
    assistantTexts: attempt.assistantTexts ?? [],
    toolMetas: attempt.toolMetas ?? [],
    acceptedSessionSpawns: attempt.acceptedSessionSpawns ?? [],
    messagesSnapshot: attempt.messagesSnapshot ?? [],
    messagingToolSentTexts: attempt.messagingToolSentTexts ?? [],
    messagingToolSentMediaUrls: attempt.messagingToolSentMediaUrls ?? [],
    messagingToolSentTargets: attempt.messagingToolSentTargets ?? [],
    messagingToolSourceReplyPayloads: attempt.messagingToolSourceReplyPayloads ?? [],
    didDeliverSourceReplyViaMessageTool: attempt.didDeliverSourceReplyViaMessageTool === true,
    itemLifecycle: attempt.itemLifecycle ?? {
      startedCount: 0,
      completedCount: 0,
      activeCount: 0,
    },
    replayMetadata: runtimeContinuationReplayMetadata ??
      attempt.replayMetadata ?? { hadPotentialSideEffects: true, replaySafe: false },
    currentAttemptReplayMetadata:
      runtimeContinuationReplayMetadata ?? attempt.currentAttemptReplayMetadata,
  });
  // Harness reports can bypass the host prompt builder. Bound them before any
  // terminal result reaches session storage, command delivery or replay.
  const rawReport = normalized.systemPromptReport;
  if (rawReport?.modelProfile !== undefined) {
    const { modelProfile: _raw, ...report } = rawReport;
    const modelProfile = readModelProfileReport(rawReport);
    normalized.systemPromptReport = modelProfile ? { ...report, modelProfile } : report;
  }
  return normalized;
}

export function hasCompletedModelProgressForIdleBreaker(
  attempt: EmbeddedRunAttemptResult,
): boolean {
  return (
    attempt.assistantTexts.some((text) => text.trim().length > 0) ||
    attempt.toolMetas.length > 0 ||
    (attempt.clientToolCalls?.length ?? 0) > 0 ||
    hasOutboundDeliveryEvidence(attempt) ||
    attempt.itemLifecycle.completedCount > 0
  );
}

export function buildTraceToolSummary(params: {
  toolMetas?: EmbeddedRunAttemptResult["toolMetas"];
  lastToolError?: EmbeddedRunAttemptResult["lastToolError"];
}): ToolSummaryTrace | undefined {
  if (!params.toolMetas?.length) {
    return undefined;
  }
  const tools = normalizeUniqueTrimmedStringList(params.toolMetas.map((entry) => entry.toolName));
  const failedToolCalls = params.toolMetas.filter((entry) => entry.isError === true).length;
  return {
    calls: params.toolMetas.length,
    tools,
    failures: failedToolCalls || Number(Boolean(params.lastToolError)),
    ...(params.lastToolError
      ? { unresolvedError: { toolName: params.lastToolError.toolName } }
      : {}),
  };
}

export function resolveSuccessfulToolNames(
  attempt: Pick<EmbeddedRunAttemptWithReceiptEvidence, "toolMetas" | "successfulNestedToolNames">,
): string[] {
  return normalizeUniqueTrimmedStringList([
    ...attempt.toolMetas.filter((entry) => entry.isError === false).map((entry) => entry.toolName),
    ...normalizeUniqueTrimmedStringList(attempt.successfulNestedToolNames).toSorted(),
  ]);
}
