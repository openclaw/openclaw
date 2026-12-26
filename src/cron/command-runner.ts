import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import { applyMarkdownTextEdits } from "../../packages/markdown-core/src/ir-spans.js";
import { scanReasoningTags } from "../../packages/markdown-core/src/reasoning-tags-batch.js";
import { prepareAgentRunTerminalReply } from "../agents/agent-run-terminal-reply.js";
import { isSilentReplyText } from "../auto-reply/tokens.js";
import { beginLifecycleWriteCustody } from "../infra/lifecycle-write-custody.js";
import { resolveShellCommandLaunch } from "../infra/node-shell.js";
import { resolveCurrentOpenClawCliInvocation } from "../infra/openclaw-cli-invocation.js";
import { hasCommandProcessCleanupError, type SpawnResult } from "../process/exec-result.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { escapeHtml } from "../shared/html-escape.js";
import { findCodeRegions, isInsideCode } from "../shared/text/code-regions.js";
import { isScheduledBackupCommand } from "./backup-command.js";
import {
  buildCronCommandSummary,
  isCronCommandActionCriticalLine,
  redactCronCommandSummaryForExternalDelivery,
} from "./command-output-summary.js";
import type { CronRunDiagnostics, CronRunOutcome, CronRunStatus, CronJob } from "./types.js";

const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60_000;
const EFFECTIVELY_UNBOUNDED_TIMEOUT_MS = 2_147_483_647;

function secondsToMs(value: number | undefined): number | undefined {
  if (typeof value !== "number") {
    return undefined;
  }
  if (value <= 0) {
    return EFFECTIVELY_UNBOUNDED_TIMEOUT_MS;
  }
  return finiteSecondsToTimerSafeMilliseconds(value) ?? undefined;
}

function formatCommand(argv: string[]): string {
  return argv.map((arg) => JSON.stringify(arg)).join(" ");
}

function commandErrorMessage(params: {
  code: number | null;
  signal: NodeJS.Signals | null;
  termination: string;
}): string {
  if (params.termination === "timeout") {
    return "command timed out";
  }
  if (params.termination === "no-output-timeout") {
    return "command produced no output before noOutputTimeoutSeconds";
  }
  if (params.termination === "signal") {
    return params.signal ? `command stopped by signal ${params.signal}` : "command stopped";
  }
  if (typeof params.code === "number") {
    return `command exited with code ${params.code}`;
  }
  return "command failed";
}

function buildDiagnostics(params: {
  command: string;
  status: CronRunStatus;
  summary?: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  stdoutTruncatedBytes?: number;
  stderrTruncatedBytes?: number;
  cleanupError?: string;
  nowMs: () => number;
}): CronRunDiagnostics {
  const truncated =
    Boolean(params.stdoutTruncatedBytes && params.stdoutTruncatedBytes > 0) ||
    Boolean(params.stderrTruncatedBytes && params.stderrTruncatedBytes > 0);
  return {
    ...(params.summary ? { summary: params.summary } : {}),
    entries: [
      {
        ts: params.nowMs(),
        source: "exec",
        severity: params.status === "ok" ? "info" : "error",
        message: params.summary
          ? `command ${params.status}: ${params.command}`
          : `command ${params.status} with no output: ${params.command}`,
        exitCode: params.code,
        truncated,
        ...(params.signal ? { toolName: `signal:${params.signal}` } : {}),
      },
      ...(params.cleanupError
        ? [
            {
              ts: params.nowMs(),
              source: "exec" as const,
              severity: "error" as const,
              message: `${params.cleanupError}: ${params.command}`,
              exitCode: params.code,
            },
          ]
        : []),
    ],
  };
}

function escapeCommandReasoningTags(text: string | undefined): string | undefined {
  if (!text?.includes("<")) {
    return text;
  }
  const { tags } = scanReasoningTags(text);
  if (tags.length === 0) {
    return text;
  }
  const code = findCodeRegions(text);
  const edits = tags
    .filter(({ index }) => !isInsideCode(index, code))
    .map(({ index, text: tag }) => ({
      start: index,
      end: index + tag.length,
      text: escapeHtml(tag),
    }));
  return applyMarkdownTextEdits(text, edits).text;
}

function stripFailedCommandReplyMarkers(text: string): string {
  const trailing = /(?:^|\r?\n)[ \t]*NO_REPLY[ \t\r\n]*$/iu.exec(text);
  let end = text.length;
  if (trailing) {
    const markerIndex = trailing.index + trailing[0].search(/\S/u);
    if (!isInsideCode(markerIndex, findCodeRegions(text))) {
      end = trailing.index;
    }
  }
  return text.slice(0, end).replace(/^NO_REPLY(?:\r?\n|$)/iu, "");
}

function prepareCronCommandOutput(
  result: SpawnResult,
  status: CronRunStatus,
): Pick<CronRunOutcome, "summary" | "replyDisposition"> & { announcementText?: string } {
  const streams = {
    stdout: result.stdout,
    stderr: result.stderr,
    preservedStdoutLines: result.preservedStdoutLines,
    preservedStderrLines: result.preservedStderrLines,
  };
  const stdoutIsMarker = isSilentReplyText(result.stdout);
  if (stdoutIsMarker && !result.stdoutTruncatedBytes) {
    return {
      replyDisposition: "silent",
      summary: buildCronCommandSummary({ ...streams, stdout: "", preservedStdoutLines: undefined }),
    };
  }

  if (status === "error") {
    const announcement = buildCronCommandSummary({
      ...streams,
      stdout: stripFailedCommandReplyMarkers(streams.stdout),
      stderr: stripFailedCommandReplyMarkers(streams.stderr),
    });
    return {
      summary: buildCronCommandSummary(streams),
      // Keep diagnostics that resemble markup visible through the channel renderer.
      announcementText: escapeCommandReasoningTags(
        redactCronCommandSummaryForExternalDelivery(announcement),
      ),
    };
  }

  // Remove an isolated clipped marker before stderr gives the combined text labels.
  const stdout = stdoutIsMarker ? "" : streams.stdout;
  const { stderr } = streams;
  const rawOutput = !stdout.trim()
    ? stderr
    : !stderr.trim()
      ? stdout
      : `stdout:\n${stdout}\n\nstderr:\n${stderr}`;
  const prepared = prepareAgentRunTerminalReply({ rawText: rawOutput });
  const disposition = prepared.terminalReply.disposition;
  if (disposition === "silent" && !result.stdoutTruncatedBytes && !result.stderrTruncatedBytes) {
    return { replyDisposition: "silent" };
  }
  const cleaned = prepared.text !== rawOutput;
  const summary = buildCronCommandSummary({
    ...streams,
    stdout: cleaned ? prepared.text : stdout,
    stderr: cleaned ? "" : stderr,
  });
  return {
    summary,
    announcementText: redactCronCommandSummaryForExternalDelivery(summary),
    replyDisposition:
      stdoutIsMarker || disposition === "silent" ? (summary ? "visible" : "empty") : disposition,
  };
}

export async function runCronCommandJob(params: {
  job: CronJob;
  abortSignal?: AbortSignal;
  nowMs?: () => number;
}): Promise<CronRunOutcome & { announcementText?: string }> {
  const nowMs = params.nowMs ?? Date.now;
  const { payload } = params.job;
  if (payload.kind !== "command") {
    return {
      status: "skipped",
      error: 'command runner requires payload.kind="command"',
    };
  }
  if (!Array.isArray(payload.argv) || payload.argv.length === 0) {
    return {
      status: "skipped",
      error: 'command payload requires non-empty "argv"',
    };
  }

  const command = formatCommand(payload.argv);
  const noOutputTimeoutMs = secondsToMs(payload.noOutputTimeoutSeconds);
  const scheduledBackup = isScheduledBackupCommand(params.job);
  const releaseCustody = scheduledBackup ? beginLifecycleWriteCustody("backup") : undefined;
  let failure: unknown;
  try {
    const produced: { result?: SpawnResult } = {};
    let result: SpawnResult;
    let cleanupFailure: Error | undefined;
    try {
      result = await withCommandProcessScope(async () => {
        const backup = scheduledBackup
          ? resolveCurrentOpenClawCliInvocation(payload.argv.slice(1))
          : undefined;
        const launch = resolveShellCommandLaunch(
          backup ? [backup.command, ...backup.args] : payload.argv,
        );
        const env = backup?.env ? { ...payload.env, ...backup.env } : payload.env;
        produced.result = await runCommandWithTimeout(launch.argv, {
          ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          timeoutMs: secondsToMs(payload.timeoutSeconds) ?? DEFAULT_COMMAND_TIMEOUT_MS,
          ...(payload.cwd ? { cwd: payload.cwd } : {}),
          ...(payload.input !== undefined ? { input: payload.input } : {}),
          ...(env ? { env } : {}),
          ...(noOutputTimeoutMs !== undefined ? { noOutputTimeoutMs } : {}),
          ...(payload.outputMaxBytes !== undefined
            ? { maxOutputBytes: payload.outputMaxBytes }
            : {}),
          preserveOutputLine: isCronCommandActionCriticalLine,
          ...(params.abortSignal ? { signal: params.abortSignal } : {}),
          killProcessTree: true,
          hostBoundTree: releaseCustody ? "require-extinction" : "release-on-success",
        });
        return produced.result;
      });
    } catch (err) {
      if (!produced.result || !hasCommandProcessCleanupError(err) || !(err instanceof Error)) {
        throw err;
      }
      failure = cleanupFailure = err;
      result = produced.result;
    }
    const termination =
      result.termination === "signal" &&
      params.abortSignal?.reason instanceof Error &&
      params.abortSignal.reason.name === "TimeoutError"
        ? "timeout"
        : result.termination;
    const ok =
      result.code === 0 &&
      !result.killed &&
      termination !== "timeout" &&
      termination !== "no-output-timeout" &&
      termination !== "signal";
    const status: CronRunStatus = ok && !cleanupFailure ? "ok" : "error";
    const { summary, announcementText, replyDisposition } = prepareCronCommandOutput(
      result,
      status,
    );
    const error = ok
      ? cleanupFailure?.message
      : commandErrorMessage({
          code: result.code,
          signal: result.signal,
          termination,
        });
    const failureNotificationDetail =
      termination === "timeout"
        ? ({ kind: "command-timeout", mode: "wall-clock" } as const)
        : termination === "no-output-timeout"
          ? ({ kind: "command-timeout", mode: "no-output" } as const)
          : termination === "exit" && typeof result.code === "number" && result.code !== 0
            ? ({ kind: "command-exit", exitCode: result.code } as const)
            : undefined;
    return {
      status,
      ...(replyDisposition ? { replyDisposition } : {}),
      ...(error ? { error } : {}),
      ...(failureNotificationDetail
        ? {
            failureNotificationDetail,
            errorClassification:
              failureNotificationDetail.kind === "command-timeout"
                ? ({ kind: "reason", reason: "timeout" } as const)
                : cleanupFailure
                  ? ({ kind: "permanent" } as const)
                  : ({ kind: "permanent", recovery: "schedule" } as const),
          }
        : ok && cleanupFailure
          ? { errorClassification: { kind: "permanent" as const } }
          : {}),
      ...(summary ? { summary } : {}),
      ...(announcementText ? { announcementText } : {}),
      diagnostics: buildDiagnostics({
        command,
        status,
        summary,
        code: result.code,
        signal: result.signal,
        stdoutTruncatedBytes: result.stdoutTruncatedBytes,
        stderrTruncatedBytes: result.stderrTruncatedBytes,
        ...(cleanupFailure ? { cleanupError: cleanupFailure.message } : {}),
        nowMs,
      }),
    };
  } catch (err) {
    failure = err;
    const error = err instanceof Error ? err.message : String(err);
    return {
      status: "error",
      error,
      ...(err instanceof Error && "code" in err && err.code === "ENOENT"
        ? { errorClassification: { kind: "permanent", recovery: "enable" } as const }
        : {}),
      diagnostics: {
        summary: error,
        entries: [
          {
            ts: nowMs(),
            source: "exec",
            severity: "error",
            message: `command failed to start: ${command}: ${error}`,
            exitCode: null,
          },
        ],
      },
    };
  } finally {
    releaseCustody?.(failure);
  }
}
