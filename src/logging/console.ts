import util from "node:util";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { stripAnsi } from "../../packages/terminal-core/src/ansi-strip.js";
import { clearActiveProgressLine } from "../../packages/terminal-core/src/progress-line.js";
import { exitAfterSignalExitBarriers } from "../cli/signal-exit-barrier.js";
import { isVerbose } from "../global-state.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { readLoggingConfig } from "./config.js";
import { tryWriteAsyncRegularFileConsoleLine } from "./console-stdio-transport.js";
import { resolveEnvLogLevelOverride } from "./env-log-level.js";
import { formatJsonConsoleLine } from "./json-console-line.js";
import { type LogLevel, normalizeLogLevel } from "./levels.js";
import { getLogger } from "./logger.js";
import { redactSensitiveText } from "./redact.js";
import { loggingState } from "./state.js";
import { formatTimestamp } from "./timestamps.js";
import type { ConsoleStyle, LoggerSettings } from "./types.js";

export type { ConsoleStyle } from "./types.js";
export { routeLogsToStderr } from "./state.js";
export { formatJsonConsoleLine };
type ConsoleSettings = {
  level: LogLevel;
  style: ConsoleStyle;
};
export type ConsoleLoggerSettings = ConsoleSettings;

function normalizeConsoleLevel(level?: string): LogLevel {
  if (isVerbose()) {
    return "debug";
  }
  if (!level && process.env.VITEST === "true" && process.env.OPENCLAW_TEST_CONSOLE !== "1") {
    return "silent";
  }
  return normalizeLogLevel(level, "info");
}

function normalizeConsoleStyle(style?: string): ConsoleStyle {
  if (style === "compact" || style === "json" || style === "pretty") {
    return style;
  }
  if (!process.stdout.isTTY) {
    return "compact";
  }
  return "pretty";
}

function resolveConsoleSettings(): ConsoleSettings {
  const envLevel = resolveEnvLogLevelOverride();
  if (
    process.env.VITEST === "true" &&
    process.env.OPENCLAW_TEST_CONSOLE !== "1" &&
    !isVerbose() &&
    !envLevel &&
    !loggingState.overrideSettings
  ) {
    return { level: "silent", style: normalizeConsoleStyle(undefined) };
  }

  const cfg = (loggingState.overrideSettings as LoggerSettings | null) ?? readLoggingConfig();
  const level = envLevel ?? normalizeConsoleLevel(cfg?.consoleLevel);
  const style = normalizeConsoleStyle(cfg?.consoleStyle);
  return { level, style };
}

export function getConsoleSettings(): ConsoleLoggerSettings {
  const cached = loggingState.cachedConsoleSettings as ConsoleSettings | null;
  if (cached) {
    return cached;
  }
  const settings = resolveConsoleSettings();
  loggingState.cachedConsoleSettings = settings;
  return settings;
}

export function setConsoleSubsystemFilter(filters?: string[] | null): void {
  if (!filters || filters.length === 0) {
    loggingState.consoleSubsystemFilter = null;
    return;
  }
  const normalized = filters.map((value) => value.trim()).filter((value) => value.length > 0);
  loggingState.consoleSubsystemFilter = normalized.length > 0 ? normalized : null;
}

export async function withConsoleSubsystemsSuppressed<T>(work: () => Promise<T>): Promise<T> {
  const previousFilter = loggingState.consoleSubsystemFilter
    ? [...loggingState.consoleSubsystemFilter]
    : null;
  setConsoleSubsystemFilter(["__openclaw_tui_quiet__"]);
  try {
    return await work();
  } finally {
    setConsoleSubsystemFilter(previousFilter);
  }
}

export function setConsoleTimestampPrefix(enabled: boolean): void {
  loggingState.consoleTimestampPrefix = enabled;
}

export function shouldLogSubsystemToConsole(subsystem?: string | null): boolean {
  const filter = loggingState.consoleSubsystemFilter;
  if (!filter || filter.length === 0) {
    return true;
  }
  const normalizedSubsystem = normalizeOptionalString(subsystem);
  if (!normalizedSubsystem) {
    return false;
  }
  return filter.some(
    (prefix) => normalizedSubsystem === prefix || normalizedSubsystem.startsWith(`${prefix}/`),
  );
}

const SUPPRESSED_CONSOLE_PREFIXES = [
  "Closing session:",
  "Opening session:",
  "Removing old closed session:",
  "Session already closed",
  "Session already open",
] as const;

const NODE_PROCESS_WARNING_PREFIX = `(${process.release.name}:${process.pid}) `;

function shouldSuppressConsoleMessage(message: string): boolean {
  return SUPPRESSED_CONSOLE_PREFIXES.some((prefix) => message.startsWith(prefix));
}

function brokenOutputReason(err: unknown): string | undefined {
  const code = (err as { code?: string })?.code;
  return code === "EPIPE"
    ? "output pipe closed (EPIPE)"
    : code === "EIO"
      ? "output I/O failed (EIO)"
      : undefined;
}

export function formatConsoleTimestamp(style: ConsoleStyle): string {
  const now = new Date();
  if (style === "pretty") {
    return formatTimestamp(now, { style: "short" }).replace(/[+-]\d{2}:\d{2}$/, "");
  }
  return formatTimestamp(now, { style: "long" });
}

function captureConsoleTraceStack(message: string, caller: (...args: unknown[]) => void): string {
  const trace = new Error(message);
  trace.name = "Trace";
  Error.captureStackTrace(trace, caller);
  return trace.stack === undefined
    ? `Trace: ${message}`
    : typeof trace.stack === "string"
      ? trace.stack
      : util.format(trace.stack);
}

function hasTimestampPrefix(value: string): boolean {
  return /^(?:\d{2}:\d{2}:\d{2}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)/.test(
    value,
  );
}

const consoleReports = resolveGlobalSingleton(
  Symbol.for("openclaw.consoleReports"),
  () => new WeakMap<object, string>(),
);

function redactConsoleText(text: string, foldSeparators = false): string {
  const redacted = redactSensitiveText(text);
  return foldSeparators ? redacted.replace(/[\u2028\u2029]/gu, " ") : redacted;
}

export function consoleReportWithFoldedSeparators(text: string) {
  if (!/[\u2028\u2029]/u.test(text)) {
    return text;
  }
  const display = () => redactConsoleText(text, true);
  const report = { toString: display, [util.inspect.custom]: display };
  consoleReports.set(report, text);
  return report;
}

function writeFormattedConsoleOutput(params: {
  level: LogLevel;
  args: unknown[];
  formatted: string;
  write: (...args: unknown[]) => void;
  caller?: (...args: unknown[]) => void;
  foldSeparators?: boolean;
}) {
  const consoleStyle = getConsoleSettings().style;
  const trimmed =
    consoleStyle !== "json" && loggingState.consoleTimestampPrefix
      ? stripAnsi(params.formatted).trimStart()
      : "";
  const timestamp =
    trimmed && !hasTimestampPrefix(trimmed) ? formatConsoleTimestamp(consoleStyle) : "";
  const stack =
    params.level === "trace" && params.caller
      ? captureConsoleTraceStack(params.formatted, params.caller)
      : undefined;
  try {
    const rendered =
      consoleStyle === "json"
        ? formatJsonConsoleLine({
            level: params.level,
            message: stripAnsi(params.formatted),
            meta: stack === undefined ? undefined : { stack: stripAnsi(stack) },
          })
        : redactConsoleText(stack ?? params.formatted, params.foldSeparators);
    const line = timestamp ? `${timestamp} ${rendered}` : rendered;
    const targetStream =
      loggingState.forceConsoleToStderr ||
      params.level === "warn" ||
      params.level === "error" ||
      params.level === "fatal" ||
      params.level === "trace"
        ? "stderr"
        : "stdout";
    clearActiveProgressLine();
    if (loggingState.forceConsoleToStderr) {
      if (!tryWriteAsyncRegularFileConsoleLine("stderr", line)) {
        process.stderr.write(`${line}\n`);
      }
    } else if (
      consoleStyle !== "json" &&
      !timestamp &&
      params.args.length === 0 &&
      stack === undefined
    ) {
      if (!tryWriteAsyncRegularFileConsoleLine(targetStream, "", params.write)) {
        params.write.apply(console, params.args as []);
      }
    } else if (!tryWriteAsyncRegularFileConsoleLine(targetStream, line, params.write)) {
      params.write.call(console, line);
    }
  } catch (err) {
    if (brokenOutputReason(err)) {
      return;
    }
    throw err;
  }
}

export function writeRootConsoleLine(method: "log" | "error", line: string): boolean {
  const rawConsole = loggingState.rawConsole;
  if (!rawConsole) {
    return false;
  }
  if (shouldSuppressConsoleMessage(line)) {
    return true;
  }
  const level = method === "error" ? "error" : "info";
  writeFormattedConsoleOutput({
    level,
    args: [line],
    formatted: line,
    write: rawConsole[method],
  });
  return true;
}

export function enableConsoleCapture(): void {
  if (loggingState.consolePatched) {
    return;
  }
  loggingState.consolePatched = true;

  if (!loggingState.streamErrorHandlersInstalled) {
    loggingState.streamErrorHandlersInstalled = true;
    for (const stream of [process.stdout, process.stderr]) {
      stream.on("error", (err) => {
        const reason = brokenOutputReason(err);
        if (reason) {
          exitAfterSignalExitBarriers(process.exitCode ?? 0, reason);
          return;
        }
        throw err;
      });
    }
  }

  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  loggingState.rawConsole = {
    log: original.log,
    info: original.info,
    warn: original.warn,
    error: original.error,
  };

  const forward = (
    level: Exclude<LogLevel, "fatal" | "silent">,
    orig: (...args: unknown[]) => void,
  ) => {
    const forwardedConsoleCall = (...args: unknown[]) => {
      const value = args.length === 1 ? args[0] : undefined;
      const report =
        typeof value === "object" && value !== null ? consoleReports.get(value) : undefined;
      const formatted = report ?? util.format(...args);
      let routedLevel = level;
      if (level === "error" && formatted.startsWith(NODE_PROCESS_WARNING_PREFIX)) {
        const caller = util.getCallSites(2, { sourceMap: false })[1];
        if (
          caller?.functionName === "writeOut" &&
          caller.scriptName === "node:internal/process/warning"
        ) {
          routedLevel = "warn";
        }
      }
      if (shouldSuppressConsoleMessage(formatted)) {
        return;
      }
      try {
        getLogger()[routedLevel](formatted);
      } catch {}
      writeFormattedConsoleOutput({
        level: routedLevel,
        args,
        formatted,
        write: orig,
        caller: forwardedConsoleCall,
        foldSeparators: report !== undefined,
      });
    };
    return forwardedConsoleCall;
  };

  console.log = forward("info", original.log);
  console.info = forward("info", original.info);
  console.warn = forward("warn", original.warn);
  console.error = forward("error", original.error);
  console.debug = forward("debug", original.debug);
  console.trace = forward("trace", original.error);
}
