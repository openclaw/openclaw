import os from "node:os";
import path from "node:path";
import { MessageChannel } from "node:worker_threads";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { Logger as TsLogger, LogLevel as TsLogLevel } from "tslog";
import type { OpenClawConfig } from "../config/types.js";
import { hasInternalDiagnosticEventInterest } from "../infra/diagnostic-event-listener-presence.js";
import {
  areDiagnosticsEnabledForProcess,
  emitDiagnosticEvent,
  emitDiagnosticEventWithTrustedTraceContext,
} from "../infra/diagnostic-events.js";
import {
  getActiveDiagnosticTraceContext,
  normalizeDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { expandHomePrefix } from "../infra/home-dir.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { DEFAULT_POSIX_TMP_ROOT } from "../infra/tmp-openclaw-dir.js";
import { readParsedField } from "../utils/string-readers.js";
import { invalidateLoggingConfigCache, readLoggingConfig } from "./config.js";
import { resolveEnvLogLevelOverride } from "./env-log-level.js";
import { type LogLevel, isLogLevelEnabled, levelToMinLevel, normalizeLogLevel } from "./levels.js";
import {
  isLegacyRollingLogFilePath,
  readExplicitLogFile,
  resolveDefaultActiveLogFile,
  resolveRollingLogFilePathForDate,
  resolveDefaultRollingLogFileName,
} from "./log-file-path.js";
import { canUseNodeFs } from "./log-file-shared.js";
import { serializeFileLogRecord, type FileLogMessagePart } from "./logger-file-message.js";
import { fileLogTransport } from "./logger-file-transport.js";
import {
  captureRuntimeCaller,
  inheritLogLevel,
  installWorkerCaller,
  createWorkerOverrideCache,
  resolveRuntimeLogMeta,
} from "./logger-runtime-meta.js";
import { redactSecrets, redactSensitiveText } from "./redact.js";
import { APPLIED_LOGGING_CONFIG_UNOWNED, loggingState } from "./state.js";
import { formatTimestamp } from "./timestamps.js";
import type { LoggerSettings } from "./types.js";
export type { LoggerSettings } from "./types.js";

const DEFAULT_LOG_DIR = DEFAULT_POSIX_TMP_ROOT;
const DEFAULT_LOG_FILE = `${DEFAULT_LOG_DIR}/openclaw.log`; // legacy single-file path

const DEFAULT_MAX_LOG_FILE_BYTES = 100 * 1024 * 1024; // 100 MB
let cachedHostname: string | null = null;

type LogObj = { date?: Date } & Record<string, unknown>;

type ResolvedSettings = {
  level: LogLevel;
  file: string;
  maxFileBytes: number;
};
export type ResolvedRuntimeSettings = ResolvedSettings & {
  rolling: boolean;
  defaultRoot?: boolean;
  target?: ReturnType<typeof fileLogTransport.prepareTarget>;
};
/** `file` is absent when the default log directory cannot be resolved. */
export type LoggerResolvedSettings = Omit<ResolvedSettings, "file"> & { file?: string };
type TsLogRecord = Record<string, unknown>;

const MAX_DIAGNOSTIC_LOG_BINDINGS_JSON_CHARS = 8 * 1024;
const MAX_DIAGNOSTIC_LOG_MESSAGE_CHARS = 4 * 1024;

function invalidateLoggerSettings(): void {
  loggingState.cachedLogger = null;
  loggingState.cachedSettings = null;
  loggingState.cachedConsoleSettings = null;
}

/** Publishes authoritative config-derived logging state for the active runtime. */
export function applyLoggingConfig(config: OpenClawConfig["logging"] | undefined): void {
  initializeLoggerSourceMapPolicy();
  loggingState.appliedConfig = config;
  invalidateLoggingConfigCache();
  invalidateLoggerSettings();
  if (loggingState.sqliteWorkerLogSubscribers.size > 0) {
    const settings = snapshotFileSettings();
    for (const port of loggingState.sqliteWorkerLogSubscribers) {
      port.postMessage(settings);
    }
  }
}

function snapshotFileSettings(): ResolvedRuntimeSettings {
  const { level, file, maxFileBytes, rolling, defaultRoot } = resolveSettings(undefined, false);
  return { level, file, maxFileBytes, rolling, defaultRoot };
}

export function createSqliteWorkerFileSettingsChannel(exit?: Promise<void>) {
  const settings = snapshotFileSettings();
  const { port1, port2 } = new MessageChannel();
  const dispose = () => {
    loggingState.sqliteWorkerLogSubscribers.delete(port1);
    port1.close();
    port2.close();
  };
  loggingState.sqliteWorkerLogSubscribers.add(port1);
  void exit?.then(dispose, dispose);
  return { endpoint: { port: port2, settings }, dispose };
}

const MAX_DIAGNOSTIC_LOG_ATTRIBUTE_COUNT = 32;
const MAX_DIAGNOSTIC_LOG_ATTRIBUTE_VALUE_CHARS = 2 * 1024;
const MAX_DIAGNOSTIC_LOG_NAME_CHARS = 120;
const MAX_FILE_LOG_CONTEXT_VALUE_CHARS = 512;
const DIAGNOSTIC_LOG_ATTRIBUTE_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/u;

type DiagnosticLogAttributes = Record<string, string | number | boolean>;

function clampLogText(value: string, maxChars: number): string {
  return value.length > maxChars ? `${truncateUtf16Safe(value, maxChars)}...(truncated)` : value;
}

function sanitizeDiagnosticLogText(value: string, maxChars: number): string {
  return clampLogText(redactSensitiveText(clampLogText(value, maxChars)), maxChars);
}

function normalizeDiagnosticLogName(value: string | undefined): string | undefined {
  if (!value || value.trim().startsWith("{")) {
    return undefined;
  }
  const sanitized = sanitizeDiagnosticLogText(value.trim(), MAX_DIAGNOSTIC_LOG_NAME_CHARS);
  return DIAGNOSTIC_LOG_ATTRIBUTE_KEY_RE.test(sanitized) ? sanitized : undefined;
}

function assignDiagnosticLogAttribute(
  attributes: DiagnosticLogAttributes,
  state: { count: number },
  key: string,
  value: unknown,
): void {
  if (state.count >= MAX_DIAGNOSTIC_LOG_ATTRIBUTE_COUNT) {
    return;
  }
  const normalizedKey = key.trim();
  if (isBlockedObjectKey(normalizedKey)) {
    return;
  }
  if (redactSensitiveText(normalizedKey) !== normalizedKey) {
    return;
  }
  if (!DIAGNOSTIC_LOG_ATTRIBUTE_KEY_RE.test(normalizedKey)) {
    return;
  }
  let attribute: string | number | boolean;
  if (typeof value === "string") {
    attribute = sanitizeDiagnosticLogText(value, MAX_DIAGNOSTIC_LOG_ATTRIBUTE_VALUE_CHARS);
  } else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
    attribute = value;
  } else {
    return;
  }
  attributes[normalizedKey] = attribute;
  state.count += 1;
}

function addDiagnosticLogAttributesFrom(
  attributes: DiagnosticLogAttributes,
  state: { count: number },
  source: Record<string, unknown> | undefined,
): void {
  if (!source) {
    return;
  }
  for (const key in source) {
    if (state.count >= MAX_DIAGNOSTIC_LOG_ATTRIBUTE_COUNT) {
      break;
    }
    if (!Object.hasOwn(source, key) || key === "trace") {
      continue;
    }
    assignDiagnosticLogAttribute(attributes, state, key, source[key]);
  }
}

function isPlainLogRecordObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function extractTraceContext(value: unknown): DiagnosticTraceContext | undefined {
  return (
    normalizeDiagnosticTraceContext(value) ??
    normalizeDiagnosticTraceContext(asOptionalRecord(value)?.trace)
  );
}

function getSortedNumericLogEntries(logObj: TsLogRecord): Array<[string, unknown]> {
  return Object.entries(logObj)
    .filter(([key]) => /^\d+$/.test(key))
    .toSorted((a, b) => Number(a[0]) - Number(b[0]));
}

function normalizeFileLogContextValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const normalized = value.trim();
    return normalized ? clampLogText(normalized, MAX_FILE_LOG_CONTEXT_VALUE_CHARS) : undefined;
  }
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
    return String(value);
  }
  return undefined;
}

function readFirstContextString(
  sources: Array<Record<string, unknown> | undefined>,
  keys: readonly string[],
): string | undefined {
  for (const source of sources) {
    const value = source ? readParsedField(source, keys, normalizeFileLogContextValue) : undefined;
    if (value) {
      return value;
    }
  }
  return undefined;
}

function resolveLogHostname(): string {
  if (cachedHostname) {
    return cachedHostname;
  }
  const hostname = os.hostname().trim();
  if (!hostname) {
    return "unknown";
  }
  cachedHostname = hostname;
  return hostname;
}

function extractLogBindingPrefix(numericArgs: unknown[]): {
  bindings?: Record<string, unknown>;
  args: unknown[];
} {
  if (
    typeof numericArgs[0] === "string" &&
    numericArgs[0].length <= MAX_DIAGNOSTIC_LOG_BINDINGS_JSON_CHARS &&
    numericArgs[0].trim().startsWith("{")
  ) {
    try {
      const parsed: unknown = JSON.parse(numericArgs[0]);
      if (isRecord(parsed)) {
        return {
          bindings: parsed,
          args: numericArgs.slice(1),
        };
      }
    } catch {
      // ignore malformed json bindings
    }
  }
  return { args: numericArgs };
}

function resolveLogTraceContext(
  bindings: Record<string, unknown> | undefined,
  numericArgs: readonly unknown[],
): { trace?: DiagnosticTraceContext; trustedTraceContext: boolean } {
  for (const value of [bindings, ...numericArgs]) {
    const trace = extractTraceContext(value);
    if (trace) {
      return { trace, trustedTraceContext: false };
    }
  }
  const activeTrace = getActiveDiagnosticTraceContext();
  return activeTrace
    ? { trace: activeTrace, trustedTraceContext: true }
    : { trustedTraceContext: false };
}

function prepareFileLogRecord(logObj: TsLogRecord): {
  fields: Record<string, string> & { hostname: string };
  messageParts: FileLogMessagePart[];
} {
  const entries = getSortedNumericLogEntries(logObj);
  const { bindings, args } = extractLogBindingPrefix(entries.map(([, value]) => value));
  // Capture context and display roles before native conversion can invoke caller code.
  const { trace } = resolveLogTraceContext(bindings, args);
  const structuredArg = isPlainLogRecordObject(args[0]) ? args[0] : undefined;
  const sources = [structuredArg, bindings, logObj];
  const metadataCount = structuredArg && typeof structuredArg.message !== "string" ? 1 : 0;
  const messageParts = entries
    .slice(entries.length - args.length + metadataCount)
    .map(([key, value]) => {
      const json =
        value != null &&
        !["string", "number", "boolean", "bigint"].includes(typeof value) &&
        !(value instanceof Error) &&
        !(isPlainLogRecordObject(value) && typeof value.message === "string");
      const part: FileLogMessagePart = { key, json };
      if (typeof value === "number" && !Number.isFinite(value)) {
        part.primitiveText = String(value);
      }
      return part;
    });
  const agentId = readFirstContextString(sources, ["agent_id", "agentId"]);
  const sessionId = readFirstContextString(sources, ["session_id", "sessionId", "sessionKey"]);
  const channel = readFirstContextString(sources, ["channel", "messageProvider"]);
  return {
    fields: {
      hostname: resolveLogHostname(),
      ...(agentId ? { agent_id: agentId } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(channel ? { channel } : {}),
      ...trace,
    },
    messageParts,
  };
}

function buildDiagnosticLogRecord(logObj: TsLogRecord) {
  const meta = logObj["_meta"] as
    | {
        logLevelName?: string;
        date?: Date;
        name?: string;
        parentNames?: string[];
        path?: {
          filePath?: string;
          fileLine?: string;
          fileColumn?: string;
          filePathWithLine?: string;
          method?: string;
        };
      }
    | undefined;
  const { bindings, args: numericArgs } = extractLogBindingPrefix(
    getSortedNumericLogEntries(logObj).map(([, value]) => value),
  );

  const { trace, trustedTraceContext } = resolveLogTraceContext(bindings, numericArgs);
  const structuredArg = numericArgs[0];
  const structuredBindings = isPlainLogRecordObject(structuredArg) ? structuredArg : undefined;
  if (structuredBindings) {
    numericArgs.shift();
  }

  let message = "";
  if (numericArgs.length > 0 && typeof numericArgs[numericArgs.length - 1] === "string") {
    message = sanitizeDiagnosticLogText(
      String(numericArgs.pop()),
      MAX_DIAGNOSTIC_LOG_MESSAGE_CHARS,
    );
  } else if (
    numericArgs.length === 1 &&
    (typeof numericArgs[0] === "number" || typeof numericArgs[0] === "boolean")
  ) {
    message = String(numericArgs[0]);
    numericArgs.length = 0;
  }
  if (!message) {
    message = "log";
  }

  const attributes: DiagnosticLogAttributes = Object.create(null) as DiagnosticLogAttributes;
  const attributeState = { count: 0 };
  addDiagnosticLogAttributesFrom(attributes, attributeState, bindings);
  addDiagnosticLogAttributesFrom(attributes, attributeState, structuredBindings);

  const code: {
    line?: number;
    functionName?: string;
  } = {};
  if (meta?.path?.fileLine) {
    const line = Number(meta.path.fileLine);
    if (Number.isFinite(line)) {
      code.line = line;
    }
  }
  if (meta?.path?.method) {
    code.functionName = sanitizeDiagnosticLogText(meta.path.method, MAX_DIAGNOSTIC_LOG_NAME_CHARS);
  }

  const loggerName = normalizeDiagnosticLogName(meta?.name);
  const loggerParents = meta?.parentNames
    ?.map(normalizeDiagnosticLogName)
    .filter((name): name is string => Boolean(name));

  return {
    event: {
      type: "log.record" as const,
      level: meta?.logLevelName ?? "INFO",
      message,
      ...(loggerName ? { loggerName } : {}),
      ...(loggerParents?.length ? { loggerParents } : {}),
      ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
      ...(Object.keys(code).length > 0 ? { code } : {}),
      ...(trace ? { trace } : {}),
    },
    trustedTraceContext,
  };
}

function attachDiagnosticEventTransport(logger: TsLogger<LogObj>): void {
  logger.attachTransport({
    format: () => "",
    write: (logObj: LogObj) => {
      if (!areDiagnosticsEnabledForProcess() || !hasInternalDiagnosticEventInterest("log.record")) {
        return;
      }
      try {
        const record = buildDiagnosticLogRecord(redactSecrets(logObj) as TsLogRecord);
        const emit = record.trustedTraceContext
          ? emitDiagnosticEventWithTrustedTraceContext
          : emitDiagnosticEvent;
        emit(record.event);
      } catch {
        // never block on logging failures
      }
    },
  });
}

function canUseSilentVitestFileLogFastPath(
  envLevel: LogLevel | undefined,
  hasOverride: boolean,
): boolean {
  return (
    process.env.VITEST === "true" &&
    process.env.OPENCLAW_TEST_FILE_LOG !== "1" &&
    !envLevel &&
    !hasOverride
  );
}

function resolveSettings(
  shared?: ResolvedRuntimeSettings,
  useLocalOverride = true,
): ResolvedRuntimeSettings {
  if (!canUseNodeFs()) {
    return {
      level: "silent",
      file: DEFAULT_LOG_FILE,
      maxFileBytes: DEFAULT_MAX_LOG_FILE_BYTES,
      rolling: false,
    };
  }

  const envLevel = resolveEnvLogLevelOverride();
  // Test runs default file logs to silent. Skip config reads and fallback load in the
  // common case to avoid pulling heavy config/schema stacks on startup.
  if (
    !shared &&
    canUseSilentVitestFileLogFastPath(
      envLevel,
      useLocalOverride && Boolean(loggingState.overrideSettings),
    )
  ) {
    return {
      level: "silent",
      file: resolveDefaultRollingLogFileName(),
      maxFileBytes: DEFAULT_MAX_LOG_FILE_BYTES,
      rolling: true,
      defaultRoot: true,
    };
  }

  const cfg: OpenClawConfig["logging"] | LoggerSettings | undefined =
    (useLocalOverride ? (loggingState.overrideSettings as LoggerSettings | null) : null) ??
    (shared ? undefined : readLoggingConfig());
  const defaultLevel =
    process.env.VITEST === "true" && process.env.OPENCLAW_TEST_FILE_LOG !== "1" ? "silent" : "info";
  const level = envLevel ?? normalizeLogLevel(cfg?.level, shared?.level ?? defaultLevel);
  const explicitFile = readExplicitLogFile(cfg?.file);
  const rolling =
    explicitFile != null ? isLegacyRollingLogFilePath(explicitFile) : (shared?.rolling ?? true);
  const file = resolveActiveLogFileWithMode(
    explicitFile ?? shared?.file ?? resolveDefaultActiveLogFile(),
    rolling,
  );
  const maxFileBytes =
    cfg?.maxFileBytes === undefined && shared
      ? shared.maxFileBytes
      : resolveMaxLogFileBytes(cfg?.maxFileBytes);
  const defaultRoot = explicitFile
    ? false
    : explicitFile == null && shared
      ? shared.defaultRoot
      : !(process.env.VITEST === "true" && process.env.OPENCLAW_TEST_FILE_LOG === "1");
  return { level, file, maxFileBytes, rolling, defaultRoot };
}

function getRuntimeFileTarget(settings: ResolvedRuntimeSettings) {
  const file = resolveActiveLogFileWithMode(settings.file, settings.rolling);
  if (settings.target?.file !== file) {
    settings.target = fileLogTransport.prepareTarget(
      file,
      settings.rolling,
      settings.target?.defaultRoot ?? settings.defaultRoot,
    );
  }
  return settings.target;
}

export async function getResolvedLoggerFileTarget(): Promise<{ file: string; rolling: boolean }> {
  const target = getRuntimeFileTarget(getRuntimeSettings());
  return { file: await fileLogTransport.resolveTarget(target), rolling: target.rolling };
}

let activeWorkerRecordSettings: ResolvedRuntimeSettings | undefined;

const workerOverrideCache = createWorkerOverrideCache<ResolvedRuntimeSettings>(resolveSettings);
const applyWorkerOverride = (shared: ResolvedRuntimeSettings) =>
  workerOverrideCache(shared, loggingState.overrideSettings);

function getRuntimeSettings(): ResolvedRuntimeSettings {
  if (activeWorkerRecordSettings) {
    return activeWorkerRecordSettings;
  }
  if (loggingState.readSqliteWorkerFileSettings) {
    const shared = loggingState.readSqliteWorkerFileSettings();
    return applyWorkerOverride(shared);
  }
  const settings =
    (loggingState.cachedSettings as ResolvedRuntimeSettings | null) ?? resolveSettings();
  loggingState.cachedSettings = settings;
  return settings;
}

export function isFileLogLevelEnabled(level: LogLevel): boolean {
  return isLogLevelEnabled(level, getFileLogLevel());
}

export function getFileLogLevel(): LogLevel {
  return getRuntimeSettings().level;
}

type SubLoggerSettings = NonNullable<Parameters<TsLogger<LogObj>["getSubLogger"]>[0]>;

// tslog's path filter cannot distinguish wrapper and application frames when
// both are inlined into the same worker bundle. Capture above the public method.
let activeLoggerCaller: ReturnType<typeof captureRuntimeCaller>;

class RuntimeLogger extends TsLogger<LogObj> {
  override child(settings?: SubLoggerSettings, logObj?: LogObj): RuntimeLogger {
    return this.getSubLogger(settings, logObj);
  }

  override getSubLogger(settings?: SubLoggerSettings, logObj?: LogObj): RuntimeLogger {
    const minLevel = settings?.minLevel ?? this.settings.minLevel;
    // tslog rejects Infinity at construction, but its runtime filter supports silent.
    const child = super.getSubLogger(
      { ...settings, minLevel: minLevel === Infinity ? levelToMinLevel("fatal") : minLevel },
      logObj,
    );
    if (!(child instanceof RuntimeLogger)) {
      throw new Error("Expected tslog to construct a RuntimeLogger child");
    }
    // tslog copies settings; retain the parent's policy unless the caller supplies its own.
    // Assigning settings.minLevel later still replaces that inherited policy.
    if (settings?.minLevel == null) {
      inheritLogLevel(child, () => this.settings.minLevel);
    } else if (minLevel === Infinity) {
      child.settings.minLevel = minLevel;
    }
    return child;
  }
}

class WorkerRuntimeLogger extends RuntimeLogger {
  constructor(...args: ConstructorParameters<typeof TsLogger<LogObj>>) {
    super(...args);
    installWorkerCaller(this, () => activeLoggerCaller);
  }

  override log(level: number, name: string, ...args: unknown[]) {
    return this.logFrom(level, name, args);
  }

  private logFrom(level: number, name: string, args: unknown[]) {
    const previousSettings = activeWorkerRecordSettings;
    const previousCaller = activeLoggerCaller;
    const read = loggingState.readSqliteWorkerFileSettings;
    if (read) {
      activeWorkerRecordSettings = applyWorkerOverride(read());
    }
    try {
      activeLoggerCaller =
        read && this.isLevelEnabled(level)
          ? captureRuntimeCaller(this.runtime, this.settings)
          : undefined;
      return super.log(level, name, ...args);
    } finally {
      activeWorkerRecordSettings = previousSettings;
      activeLoggerCaller = previousCaller;
    }
  }

  override silly(...args: unknown[]) {
    return this.logFrom(TsLogLevel.SILLY, "SILLY", args);
  }

  override trace(...args: unknown[]) {
    return this.logFrom(TsLogLevel.TRACE, "TRACE", args);
  }

  override debug(...args: unknown[]) {
    return this.logFrom(TsLogLevel.DEBUG, "DEBUG", args);
  }

  override info(...args: unknown[]) {
    return this.logFrom(TsLogLevel.INFO, "INFO", args);
  }

  override warn(...args: unknown[]) {
    return this.logFrom(TsLogLevel.WARN, "WARN", args);
  }

  override error(...args: unknown[]) {
    return this.logFrom(TsLogLevel.ERROR, "ERROR", args);
  }

  override fatal(...args: unknown[]) {
    return this.logFrom(TsLogLevel.FATAL, "FATAL", args);
  }
}

function initializeLoggerSourceMapPolicy(): void {
  // Publish the default with logging config before runtime workers capture the environment.
  if (typeof process !== "undefined" && process.env) {
    process.env.TSLOG_SOURCE_MAPS ??= "off";
  }
}

function buildLogger(): TsLogger<LogObj> {
  initializeLoggerSourceMapPolicy();
  const Logger = loggingState.readSqliteWorkerFileSettings ? WorkerRuntimeLogger : RuntimeLogger;
  const logger = new Logger({
    name: "openclaw",
    mask: { keys: [] },
    meta: { property: "_meta" },
    minLevel: levelToMinLevel("fatal"),
    type: "hidden", // no ansi formatting
  });
  inheritLogLevel(logger, () => levelToMinLevel(getFileLogLevel()));
  logger.attachTransport({
    // OpenClaw owns JSON serialization; tslog's formatted line is unused.
    format: () => "",
    write: (logObj: LogObj) => {
      try {
        const settings = getRuntimeSettings();
        if (settings.level === "silent") {
          return;
        }
        const targetPreparation = getRuntimeFileTarget(settings);
        const time = formatTimestamp(logObj.date ?? new Date(), { style: "long" });
        const { fields, messageParts } = prepareFileLogRecord(logObj as TsLogRecord);
        const line = serializeFileLogRecord(
          {
            ...logObj,
            _meta: resolveRuntimeLogMeta(logObj["_meta"], fields.hostname),
            time,
            ...fields,
          },
          messageParts,
        );
        fileLogTransport.enqueue({
          file: targetPreparation.file,
          targetPreparation,
          hostname: fields.hostname,
          maxFileBytes: settings.maxFileBytes,
          payload: `${line}\n`,
        });
      } catch {
        // never block on logging failures
      }
    },
  });
  attachDiagnosticEventTransport(logger);

  return logger;
}

function resolveMaxLogFileBytes(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  return DEFAULT_MAX_LOG_FILE_BYTES;
}

export function getLogger(): TsLogger<LogObj> {
  const cachedLogger = loggingState.cachedLogger as TsLogger<LogObj> | null;
  if (cachedLogger) {
    return cachedLogger;
  }
  getRuntimeSettings();
  const logger = buildLogger();
  loggingState.cachedLogger = logger;
  return logger;
}

export function getChildLogger(
  bindings?: Record<string, unknown>,
  opts?: { level?: LogLevel },
): TsLogger<LogObj> {
  const base = getLogger();
  const name = bindings ? JSON.stringify(bindings) : undefined;
  return base.getSubLogger({
    name,
    prefix: bindings ? [name ?? ""] : [],
    ...(opts?.level ? { minLevel: levelToMinLevel(opts.level) } : {}),
  });
}

// Preserve variadic, object-first consumers through tslog's generic log entrypoint.
export function toPinoLikeLogger(logger: TsLogger<LogObj>, level: LogLevel): PinoLikeLogger {
  return {
    level,
    child: (bindings) => {
      const minLevel = logger.settings.minLevel;
      const child = logger.getSubLogger({
        name: bindings ? JSON.stringify(bindings) : undefined,
        minLevel: minLevel === Infinity ? levelToMinLevel("fatal") : minLevel,
      });
      inheritLogLevel(child, () => logger.settings.minLevel);
      return toPinoLikeLogger(child, level);
    },
    trace: (...args: unknown[]) => logger.log(levelToMinLevel("trace"), "TRACE", ...args),
    debug: (...args: unknown[]) => logger.log(levelToMinLevel("debug"), "DEBUG", ...args),
    info: (...args: unknown[]) => logger.log(levelToMinLevel("info"), "INFO", ...args),
    warn: (...args: unknown[]) => logger.log(levelToMinLevel("warn"), "WARN", ...args),
    error: (...args: unknown[]) => logger.log(levelToMinLevel("error"), "ERROR", ...args),
    fatal: (...args: unknown[]) => logger.log(levelToMinLevel("fatal"), "FATAL", ...args),
  };
}

export type PinoLikeLogger = {
  level: string;
  child: (bindings?: Record<string, unknown>) => PinoLikeLogger;
  trace: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  fatal: (...args: unknown[]) => void;
};

/**
 * `file` is absent when the default log directory cannot be resolved. The file
 * transport then drops records with a warning that names the cause; readers
 * report the path as unavailable instead of failing.
 */
export async function getResolvedLoggerSettings(): Promise<LoggerResolvedSettings> {
  const settings = getRuntimeSettings();
  const target = getRuntimeFileTarget(settings);
  return {
    level: settings.level,
    file: await fileLogTransport.resolveTarget(target).catch(() => undefined),
    maxFileBytes: settings.maxFileBytes,
  };
}

/** Flushes queued file logs before a graceful owner exits the process. */
export async function flushLogger(): Promise<void> {
  await fileLogTransport.flush();
}

// Test helpers
export function setLoggerOverride(settings: LoggerSettings | null) {
  loggingState.overrideSettings = settings;
  invalidateLoggerSettings();
}

export function resetLogger() {
  loggingState.appliedConfig = APPLIED_LOGGING_CONFIG_UNOWNED;
  loggingState.overrideSettings = null;
  invalidateLoggingConfigCache();
  cachedHostname = null;
  invalidateLoggerSettings();
}

function resolveActiveLogFileWithMode(file: string, rolling: boolean): string {
  const expandedFile = expandHomePrefix(file);
  return rolling ? resolveRollingLogFilePathForDate(expandedFile, new Date()) : expandedFile;
}
