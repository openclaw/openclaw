import { formatDurationCompact } from "../infra/format-time/format-duration.ts";
import { normalizeAgentId } from "../routing/session-key.js";
import { resolveAgentConfig } from "./agent-scope-config.js";
import { listActiveProcessSessionReferences } from "./bash-process-references.js";
import { renderExecOutputTrim } from "./bash-tools.exec-output-trim.js";
import {
  buildBackgroundExecFollowUp,
  type ExecDroppedOutputFacts,
  type ExecProcessOutcome,
  EXEC_EARLIER_OUTPUT_OMITTED,
  renderExecDroppedOutputNote,
  renderExecOutputText,
} from "./bash-tools.exec-output.js";
import type { ExecToolApprovalReview, ExecToolDetails } from "./bash-tools.exec-result.types.js";
import type { ExecProcessHandle } from "./bash-tools.exec-runtime.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import { markProcessOutput } from "./bash-tools.process-output.js";
import type { AgentToolResult } from "./runtime/index.js";
import { formatFullOutputFooter } from "./sessions/tools/tool-contracts.js";
import { isToolResultValueDelivery } from "./tool-result-limits.js";
import { textResult } from "./tools/tool-results.js";

export function attachExecApprovalReview(
  result: AgentToolResult<ExecToolDetails>,
  review?: ExecToolApprovalReview,
): AgentToolResult<ExecToolDetails> {
  if (review) {
    result.details.approvalReviews = [review];
    result.details.approvalReviewOutcome = review.status === "approved" ? "approved" : "denied";
  }
  return result;
}

export function buildExecRunningResult(
  run: Pick<ExecProcessHandle, "session" | "startedAt">,
  yieldMs: number | undefined,
  warnings: readonly string[],
): AgentToolResult<ExecToolDetails> {
  const { session, startedAt } = run;
  const otherRunning = listActiveProcessSessionReferences({
    scopeKey: session.scopeKey,
    exclude: session,
  }).map((other) => `${other.sessionId} (${other.name})`);
  const followUp = buildBackgroundExecFollowUp(session, yieldMs, otherRunning);
  const deadlineAtMs = session.processActivity?.deadlineAtMs;
  const deadline =
    deadlineAtMs === undefined
      ? ""
      : `, times out in ${formatDurationCompact(Math.max(1_000, deadlineAtMs - Date.now()))}`;
  const warningText = warnings.join("\n");
  return textResult(
    `${warnings.length ? warningText + "\n\n" : ""}Command still running (session ${session.id}, pid ${session.pid ?? "n/a"})${deadline}. ${followUp}`,
    {
      status: "running",
      sessionId: session.id,
      pid: session.pid ?? undefined,
      startedAt,
      ...(deadlineAtMs === undefined ? {} : { deadlineAtMs }),
      cwd: session.cwd,
      tail: session.tail,
      ...(warnings.length ? { warningText } : {}),
      followUp,
    },
  );
}

const EXEC_DURATION_NOTE_MS = 10_000;

function renderExecDurationNote(outcome: ExecProcessOutcome): string {
  return outcome.durationMs >= EXEC_DURATION_NOTE_MS &&
    !outcome.timedOut &&
    !outcome.noOutputTimedOut
    ? `\n\n(took ${formatDurationCompact(outcome.durationMs)})`
    : "";
}

export function buildExecForegroundResult(params: {
  outcome: ExecProcessOutcome;
  cwd?: string;
  warningText?: string;
  session?: ExecDroppedOutputFacts & { readonly aggregated?: string };
}): AgentToolResult<ExecToolDetails> {
  const warning = params.warningText?.trim();
  const warningText = warning ? `${params.warningText}\n\n` : "";
  const retentionCapNote = params.session ? renderExecDroppedOutputNote(params.session) : "";
  const detailWarning = [warning, retentionCapNote && EXEC_EARLIER_OUTPUT_OMITTED]
    .filter(Boolean)
    .join("\n\n");
  const file = params.session?.outputFile;
  const spillPath = file?.path ?? params.session?.logPath;
  const spillTruncated = file?.limitReached === true;
  const outcome = params.outcome;
  const details: ExecToolDetails = {
    status: outcome.status,
    exitCode: outcome.status === "failed" ? (outcome.exitCode ?? null) : outcome.exitCode,
    exitSignal: outcome.exitSignal,
    ...(outcome.status === "failed" ? { failureKind: outcome.failureKind } : {}),
    exitReason: outcome.exitReason,
    durationMs: outcome.durationMs,
    aggregated:
      outcome.status === "completed" && outcome.exitCode === 0
        ? (params.session?.aggregated ?? outcome.aggregated)
        : outcome.aggregated,
    ...(outcome.status === "failed" ? { timedOut: outcome.timedOut } : {}),
    noOutputTimedOut: outcome.noOutputTimedOut,
    cwd: params.cwd,
    ...(detailWarning ? { warningText: detailWarning } : {}),
    ...(spillPath
      ? { spill: { path: spillPath, ...(spillTruncated ? { truncated: true } : {}) } }
      : {}),
  };
  if (params.outcome.status === "failed") {
    const linuxOomGuidance =
      params.outcome.failureKind === "signal" &&
      params.outcome.exitReason === "signal" &&
      params.outcome.oomScoreWrapperSelected === true &&
      (params.outcome.exitSignal === "SIGKILL" || params.outcome.exitSignal === 9)
        ? "\n\nOpenClaw selected its Linux OOM-score wrapper, which attempts to set this child's oom_score_adj to 1000. " +
          "SIGKILL alone does not identify whether the Linux OOM killer, an operator, or another process sent it. " +
          "Check cgroup memory events or kernel logs. If they show memory pressure, narrow the command or adjust memory, concurrency, or resource limits."
        : "";
    const outputText = `${retentionCapNote}${warningText}${params.outcome.reason}${linuxOomGuidance}${renderExecDurationNote(outcome)}`;
    const message = `${retentionCapNote}${warningText}${params.outcome.message}${linuxOomGuidance}`;
    const failed = { ...details, status: "failed" as const, message };
    markProcessOutput(
      failed,
      outputText,
      retentionCapNote + warningText,
      params.outcome.aggregated,
      "",
      warningText,
    );
    return textResult(outputText, failed);
  }
  // Settlement owns foreground trim eligibility; Code Mode value calls keep the full value.
  const trimPlan =
    spillPath && !spillTruncated && !isToolResultValueDelivery()
      ? params.session?.foregroundTrimPlan
      : undefined;
  const exitSuffix =
    outcome.exitCode !== 0 ? `\n\n(Command exited with code ${outcome.exitCode})` : "";
  const renderedOutput =
    trimPlan && spillPath
      ? `${renderExecOutputTrim(trimPlan, { path: spillPath })}${params.session?.aggregated !== undefined ? exitSuffix : ""}`
      : renderExecOutputText(params.outcome.aggregated);
  const outputText = `${retentionCapNote}${warningText}${renderedOutput}${renderExecDurationNote(outcome)}`;
  const output =
    exitSuffix && renderedOutput.endsWith(exitSuffix)
      ? renderedOutput.slice(0, -exitSuffix.length)
      : renderedOutput;
  const recovery = trimPlan && spillPath ? formatFullOutputFooter(spillPath) : "";
  markProcessOutput(
    details,
    outputText,
    retentionCapNote + warningText,
    output,
    recovery,
    warningText,
  );
  return textResult(outputText, details);
}

export function resolveExecReviewerDefaults(params: {
  defaults?: ExecToolDefaults;
  agentId?: string;
}) {
  if (params.defaults?.reviewer) {
    return params.defaults.reviewer;
  }
  const cfg = params.defaults?.config;
  const agentId = params.agentId ? normalizeAgentId(params.agentId) : undefined;
  const agentExec = agentId && cfg ? resolveAgentConfig(cfg, agentId)?.tools?.exec : undefined;
  return agentExec?.reviewer ?? cfg?.tools?.exec?.reviewer;
}
