import { StringDecoder } from "node:string_decoder";
import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import { prepareAgentRunTerminalReply } from "../agents/agent-run-terminal-reply.js";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { beginLifecycleWriteCustody } from "../infra/lifecycle-write-custody.js";
import { resolveShellCommandLaunch } from "../infra/node-shell.js";
import { resolveCurrentOpenClawCliInvocation } from "../infra/openclaw-cli-invocation.js";
import type { CommandOutputStream } from "../process/exec-output.js";
import { hasCommandProcessCleanupError, type SpawnResult } from "../process/exec-result.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { isScheduledBackupCommand } from "./backup-command.js";
import {
  buildCronCommandSummary,
  isCronCommandActionCriticalLine,
} from "./command-output-summary.js";
import { normalizeCronCompletionText } from "./completion-status.js";
import type { CronRunDiagnostics, CronRunOutcome, CronRunStatus, CronJob } from "./types.js";

const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60_000;
const EFFECTIVELY_UNBOUNDED_TIMEOUT_MS = 2_147_483_647;
const MAX_FULL_CLASSIFY_BYTES = 64 * 1024;
const MAX_STREAMING_LINE_CHARS = 8 * 1024;

function hasMeaningfulStreamOutput(stream: string): boolean {
  const preparedStream = prepareAgentRunTerminalReply({ rawText: stream });
  return (
    preparedStream.terminalReply.disposition !== "silent" &&
    normalizeCronCompletionText(preparedStream.text) !== undefined
  );
}

type StreamClassifierState = {
  sawBytes: boolean;
  fullBytes: number;
  fullChunks: Buffer[];
  streaming: boolean;
  meaningful: boolean;
  decoder: StringDecoder;
  pendingLine: string;
};

function createStreamClassifierState(): StreamClassifierState {
  return {
    sawBytes: false,
    fullBytes: 0,
    fullChunks: [],
    streaming: false,
    meaningful: false,
    decoder: new StringDecoder("utf8"),
    pendingLine: "",
  };
}

function createCronCommandOutputClassifier() {
  const states: Record<CommandOutputStream, StreamClassifierState> = {
    stdout: createStreamClassifierState(),
    stderr: createStreamClassifierState(),
  };

  const inspectStreamingText = (state: StreamClassifierState, text: string) => {
    if (!text || state.meaningful) {
      return;
    }
    const combined = state.pendingLine + text;
    const lines = combined.split(/\r?\n/);
    const trailing = lines.pop() ?? "";
    for (const line of lines) {
      if (hasMeaningfulStreamOutput(line)) {
        state.meaningful = true;
        state.pendingLine = "";
        return;
      }
    }
    let pending = trailing.trimStart();
    while (pending.length > MAX_STREAMING_LINE_CHARS) {
      const window = pending.slice(0, MAX_STREAMING_LINE_CHARS);
      const lastWhitespace = window.search(/\s\S*$/u);
      if (lastWhitespace < 0) {
        state.meaningful = true;
        state.pendingLine = "";
        return;
      }
      if (hasMeaningfulStreamOutput(window.slice(0, lastWhitespace))) {
        state.meaningful = true;
        state.pendingLine = "";
        return;
      }
      pending = pending.slice(lastWhitespace + 1).trimStart();
    }
    state.pendingLine = pending;
  };

  const onOutputChunk = (chunk: Buffer, stream: CommandOutputStream): void => {
    if (chunk.byteLength === 0) {
      return;
    }
    const state = states[stream];
    state.sawBytes = true;
    if (state.meaningful) {
      return;
    }
    if (!state.streaming) {
      if (state.fullBytes + chunk.byteLength <= MAX_FULL_CLASSIFY_BYTES) {
        state.fullChunks.push(chunk);
        state.fullBytes += chunk.byteLength;
        return;
      }
      const buffered = Buffer.concat(state.fullChunks, state.fullBytes);
      state.fullChunks = [];
      state.streaming = true;
      const decoded = state.decoder.write(buffered) + state.decoder.write(chunk);
      const lastNewline = decoded.lastIndexOf("\n");
      if (lastNewline >= 0) {
        const prefix = decoded.slice(0, lastNewline);
        if (hasMeaningfulStreamOutput(prefix)) {
          state.meaningful = true;
          return;
        }
        inspectStreamingText(state, decoded.slice(lastNewline + 1));
      } else {
        inspectStreamingText(state, decoded);
      }
      return;
    }
    inspectStreamingText(state, state.decoder.write(chunk));
  };

  const hasMeaningfulOutput = (stream: CommandOutputStream): boolean | undefined => {
    const state = states[stream];
    if (!state.sawBytes) {
      return undefined;
    }
    if (!state.streaming) {
      const full = Buffer.concat(state.fullChunks, state.fullBytes).toString("utf8");
      return hasMeaningfulStreamOutput(full);
    }
    if (state.meaningful) {
      return true;
    }
    const trailing = state.pendingLine + state.decoder.end();
    state.pendingLine = "";
    if (trailing && hasMeaningfulStreamOutput(trailing)) {
      state.meaningful = true;
    }
    return state.meaningful;
  };

  return { onOutputChunk, hasMeaningfulOutput };
}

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

export async function runCronCommandJob(params: {
  job: CronJob;
  abortSignal?: AbortSignal;
  nowMs?: () => number;
}): Promise<CronRunOutcome> {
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
    const outputClassifier = createCronCommandOutputClassifier();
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
          onOutputChunk: outputClassifier.onOutputChunk,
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
    const silent = !result.stdoutTruncatedBytes && result.stdout.trim() === SILENT_REPLY_TOKEN;
    const rawSummary = buildCronCommandSummary({
      stdout: result.stdout,
      stderr: result.stderr,
      preservedStdoutLines: result.preservedStdoutLines,
      preservedStderrLines: result.preservedStderrLines,
    });
    const rawOutput =
      result.stdout.trim() && result.stderr.trim()
        ? `stdout:\n${result.stdout}\n\nstderr:\n${result.stderr}`
        : result.stdout.trim()
          ? result.stdout
          : result.stderr;
    const prepared =
      status === "ok" ? prepareAgentRunTerminalReply({ rawText: rawOutput }) : undefined;
    const summary =
      prepared && prepared.text !== rawOutput ? prepared.text || undefined : rawSummary;
    const stdoutHasOutput = result.stdoutTruncatedBytes
      ? (outputClassifier.hasMeaningfulOutput("stdout") ?? hasMeaningfulStreamOutput(result.stdout))
      : hasMeaningfulStreamOutput(result.stdout);
    const stderrHasOutput = result.stderrTruncatedBytes
      ? (outputClassifier.hasMeaningfulOutput("stderr") ?? hasMeaningfulStreamOutput(result.stderr))
      : hasMeaningfulStreamOutput(result.stderr);
    const hasFinalOutput =
      status === "ok" &&
      !silent &&
      (Boolean(result.stdoutTruncatedBytes) ||
        Boolean(result.stderrTruncatedBytes) ||
        prepared?.terminalReply.disposition !== "silent") &&
      (stdoutHasOutput ||
        stderrHasOutput ||
        (result.preservedStdoutLines?.some((line) => hasMeaningfulStreamOutput(line)) ?? false) ||
        (result.preservedStderrLines?.some((line) => hasMeaningfulStreamOutput(line)) ?? false));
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
      ...(silent
        ? { replyDisposition: "silent" as const }
        : prepared
          ? { replyDisposition: prepared.terminalReply.disposition }
          : {}),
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
      hasFinalOutput,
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
