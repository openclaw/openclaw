import {
  collectNestedErrorCandidates,
  toErrorObject,
} from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";

const commandCleanupUncertain = Symbol.for("openclaw.command-cleanup-uncertain");
const commandCleanupMessage = "Command cleanup could not confirm that owned work stopped";

function isCanonicalCommandProcessCleanupError(candidate: unknown): boolean {
  try {
    return Object.getOwnPropertyDescriptor(candidate, commandCleanupUncertain)?.value === true;
  } catch {
    return false;
  }
}

export class CommandProcessCleanupError extends Error {
  readonly code = "ERR_COMMAND_PROCESS_CLEANUP_UNCERTAIN";
  readonly cleanup = "uncertain";

  constructor(options?: ErrorOptions) {
    let message = commandCleanupMessage;
    for (const candidate of collectNestedErrorCandidates(options?.cause)) {
      if (!isCanonicalCommandProcessCleanupError(candidate)) {
        continue;
      }
      try {
        const detail: unknown = Object.getOwnPropertyDescriptor(candidate, "message")?.value;
        if (typeof detail === "string" && detail.trim() && detail !== commandCleanupMessage) {
          message = detail;
          break;
        }
      } catch {}
    }
    super(message, options);
    this.name = "CommandProcessCleanupError";
    Object.defineProperty(this, commandCleanupUncertain, { value: true });
  }
}

export function hasCommandProcessCleanupError(error: unknown): boolean {
  return collectNestedErrorCandidates(error).some(isCanonicalCommandProcessCleanupError);
}

export function ignoreNonCleanupCommandError(error: unknown): null {
  if (hasCommandProcessCleanupError(error)) {
    throw error;
  }
  return null;
}

export type SpawnResult = {
  pid?: number;
  stdout: string;
  stderr: string;
  stdoutTruncatedBytes?: number;
  stderrTruncatedBytes?: number;
  preservedStdoutLines?: string[];
  preservedStderrLines?: string[];
  code: number | null;
  signal: NodeJS.Signals | null;
  killed: boolean;
  killIssuedByAbort?: boolean;
  cleanup?: "normal" | "cooperative" | "forced" | "uncertain";
  termination: "exit" | "timeout" | "no-output-timeout" | "signal";
  noOutputTimedOut?: boolean;
  outputLimitExceeded?: boolean;
  outputErrorStream?: "stdout" | "stderr";
};

type CommandProcessCleanup = Promise<NonNullable<SpawnResult["cleanup"]>>;
const commandProcessCleanup = Symbol.for("openclaw.command-process-cleanup");

export function recordCommandProcessCleanup<Result extends object>(
  result: Result,
  cleanup: CommandProcessCleanup | undefined,
): Result {
  return cleanup
    ? Object.defineProperty(result, commandProcessCleanup, { value: cleanup })
    : result;
}

export function readCommandProcessCleanup(result: object): CommandProcessCleanup | undefined {
  const descriptor: TypedPropertyDescriptor<CommandProcessCleanup> | undefined =
    Object.getOwnPropertyDescriptor(result, commandProcessCleanup);
  return descriptor?.value;
}

export type CommandProcessOutcome = Pick<
  SpawnResult,
  "pid" | "code" | "cleanup" | "termination" | "killIssuedByAbort" | "outputLimitExceeded"
> & {
  inputReleased?: boolean;
};
const commandFailureOutcome = Symbol.for("openclaw.command-process-outcome");

export function recordCommandProcessFailure(error: unknown, outcome: CommandProcessOutcome): Error {
  const failure = toErrorObject(error, "Command failed");
  const target = Object.isExtensible(failure)
    ? failure
    : new Error(failure.message, { cause: failure });
  return Object.defineProperty(target, commandFailureOutcome, {
    value: Object.freeze({ ...outcome }),
    configurable: true,
  });
}

export function readCommandProcessFailure(error: unknown): CommandProcessOutcome | undefined {
  for (const cause of collectNestedErrorCandidates(error)) {
    try {
      const descriptor: TypedPropertyDescriptor<CommandProcessOutcome> | undefined = isRecord(cause)
        ? Object.getOwnPropertyDescriptor(cause, commandFailureOutcome)
        : undefined;
      if (descriptor?.value) {
        return descriptor.value;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export const TIMEOUT_EXIT_CODE = 124;

export function createInterruptedCommandOutcome(params: {
  reason: Exclude<SpawnResult["termination"], "exit"> | "output-limit";
  pid: number | undefined;
  killed: boolean;
}) {
  const { reason, pid, killed } = params;
  return {
    pid,
    code: reason === "timeout" || reason === "no-output-timeout" ? TIMEOUT_EXIT_CODE : null,
    signal: null,
    killed,
    killIssuedByAbort: reason === "signal" || reason === "output-limit" || undefined,
    cleanup: "uncertain" as const,
    termination: reason === "output-limit" ? ("signal" as const) : reason,
    noOutputTimedOut: reason === "no-output-timeout",
    outputLimitExceeded: reason === "output-limit" || undefined,
  };
}

export function createSanitizedCommandError(result: {
  code?: unknown;
  exitCode?: unknown;
  signal?: unknown;
  timedOut?: boolean;
  isCanceled?: boolean;
  isMaxBuffer?: boolean;
  isTerminated?: boolean;
}): Error {
  const code = typeof result.code === "string" ? result.code : undefined;
  const exitCode = typeof result.exitCode === "number" ? result.exitCode : undefined;
  const signal = typeof result.signal === "string" ? result.signal : undefined;
  const message = result.timedOut
    ? "Command timed out"
    : result.isMaxBuffer
      ? "Command output exceeded its capture limit"
      : result.isCanceled
        ? "Command was canceled"
        : result.isTerminated
          ? `Command was terminated${signal ? ` by ${signal}` : ""}`
          : exitCode !== undefined && exitCode !== 0
            ? `Command exited with code ${exitCode}`
            : `Command failed during launch or output capture${code ? ` (${code})` : ""}`;
  return Object.assign(new Error(message), {
    ...(code ? { code } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(signal ? { signal } : {}),
  });
}

type CommandFailure = Omit<Parameters<typeof createSanitizedCommandError>[0], "code"> & {
  failed: boolean;
  cause?: unknown;
};

export function isPlainCommandExitFailure(result: CommandFailure): boolean {
  return (
    result.failed &&
    typeof result.exitCode === "number" &&
    result.exitCode !== 0 &&
    result.signal === undefined &&
    result.cause === undefined &&
    !result.timedOut &&
    !result.isCanceled &&
    !result.isMaxBuffer &&
    !result.isTerminated
  );
}

export function isPlainCommandSignalFailure(result: CommandFailure): boolean {
  return (
    result.failed &&
    result.exitCode === undefined &&
    typeof result.signal === "string" &&
    result.cause === undefined &&
    !result.timedOut &&
    !result.isCanceled &&
    !result.isMaxBuffer &&
    result.isTerminated === true
  );
}

export function resolveProcessExitCode(params: {
  explicitCode: number | null | undefined;
  childExitCode: number | null | undefined;
  resolvedSignal: NodeJS.Signals | null;
  usesWindowsExitCodeShim: boolean;
  timedOut: boolean;
  noOutputTimedOut: boolean;
  killIssuedByTimeout: boolean;
  killIssuedByAbort?: boolean;
}): number | null {
  return (
    params.explicitCode ??
    params.childExitCode ??
    (params.usesWindowsExitCodeShim &&
    params.resolvedSignal == null &&
    !params.timedOut &&
    !params.noOutputTimedOut &&
    !params.killIssuedByTimeout &&
    !params.killIssuedByAbort
      ? 0
      : null)
  );
}
