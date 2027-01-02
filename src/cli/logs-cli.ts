import { setTimeout as delay } from "node:timers/promises";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import {
  coerceErrorMessage as normalizeErrorMessage,
  toStringifiedError,
} from "@openclaw/normalization-core/error-coercion";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import {
  resolveIntegerOption,
  resolvePositiveTimerTimeoutMs,
} from "@openclaw/normalization-core/number-coercion";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import {
  hasNonEmptyString,
  normalizeLowercaseStringOrEmpty,
} from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { readConnectPairingRequiredMessage } from "../../packages/gateway-protocol/src/connect-error-details.js";
import { isGatewayRestartUnavailableError } from "../../packages/gateway-protocol/src/restart-unavailable.js";
import type { LogsTailResult } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { clearActiveProgressLine } from "../../packages/terminal-core/src/progress-line.js";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { createSafeStreamWriter } from "../../packages/terminal-core/src/stream-writer.js";
import { colorize, isRich, theme } from "../../packages/terminal-core/src/theme.js";
import { readGatewayDispatchConfig } from "../config/gateway-dispatch-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  buildGatewayConnectionDetails,
  isGatewayTransportError,
  type GatewayConnectionDetails,
} from "../gateway/call.js";
import { projectGatewayConnectionDetailsForDiagnostics } from "../gateway/connection-details.js";
import { resolveExplicitGatewayAuth } from "../gateway/credentials.js";
import { isLoopbackHost } from "../gateway/net.js";
import { computeBackoff } from "../infra/backoff.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readConfiguredLogTail } from "../logging/log-tail.js";
import { parseLogLine } from "../logging/parse-log-line.js";
import { redactSensitiveLines, resolveRedactOptions } from "../logging/redact.js";
import { formatTimestamp } from "../logging/timestamps.js";
import { defaultRuntime } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { formatCliCommand } from "./command-format.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { resolveGatewayLocalPortOverride } from "./gateway-port-option.js";
import { addGatewayClientOptions } from "./gateway-rpc.js";
import type { GatewayRpcOpts } from "./gateway-rpc.types.js";
import { formatDocsHelp } from "./help-format.js";
import {
  parseLogsTimeoutMs,
  requestLogsTail,
  type LogsFollowConnection,
} from "./logs-cli.gateway.js";
import { parseLogsPositiveInt } from "./logs-cli.options.js";

type LogsTailPayload = Partial<Omit<LogsTailResult, "cursor">> & {
  source?: string;
  sourceKind?: "file" | "journal";
  service?: {
    pid?: number;
    unit?: string;
  };
  cursor?: number | string;
  localFallback?: boolean;
};

type GatewayRecoveryResult =
  | { ok: true; payload: LogsTailPayload; startedAt: string }
  | { ok: false; error: unknown };

type GatewayRecoveryState =
  | { kind: "idle" }
  | {
      kind: "probing";
      promise: Promise<GatewayRecoveryResult>;
      abortController: AbortController;
    }
  | { kind: "settled"; result: GatewayRecoveryResult };

type LogsCliOptions = GatewayRpcOpts & {
  limit?: string;
  maxBytes?: string;
  follow?: boolean;
  interval?: string;
  plain?: boolean;
  color?: boolean;
  localTime?: boolean;
  utc?: boolean;
};

type LogsRequestOptions = LogsCliOptions & {
  localPortOverride?: number;
  connection: GatewayConnectionDetails;
  config?: OpenClawConfig;
  localConfigUnavailable?: boolean;
};

const LOCAL_FALLBACK_NOTICE = "Local Gateway RPC unavailable; reading configured file log instead.";
const JOURNAL_FALLBACK_NOTICE =
  "Local Gateway RPC unavailable; reading active systemd gateway journal instead.";
const JOURNAL_CURSOR_PREFIX = "-- cursor: ";
const LOGS_MAX_LIMIT = 5000;
const LOGS_MAX_BYTES = 1_000_000;
const INVALID_LOGS_TAIL_REPLY =
  "Gateway logs.tail reply did not include a valid log page. Try again, or contact the Gateway administrator if the problem persists.";

function isOptionalNonNegativeInteger(value: unknown): boolean {
  return (
    value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
  );
}

function isOptionalCursor(value: unknown): boolean {
  return isOptionalNonNegativeInteger(value) || value === undefined || typeof value === "string";
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isLogsTailPayload(reply: unknown): reply is LogsTailPayload {
  if (!isRecord(reply) || !isStringArray(reply.lines)) {
    return false;
  }
  if (reply.file !== undefined && !hasNonEmptyString(reply.file)) {
    return false;
  }
  if (
    !isOptionalCursor(reply.cursor) ||
    !isOptionalNonNegativeInteger(reply.size) ||
    !isOptionalNonNegativeInteger(reply.skippedBytes) ||
    !isOptionalBoolean(reply.truncated) ||
    !isOptionalBoolean(reply.reset) ||
    !isOptionalBoolean(reply.localFallback) ||
    !isOptionalString(reply.source)
  ) {
    return false;
  }
  if (
    reply.sourceKind !== undefined &&
    reply.sourceKind !== "file" &&
    reply.sourceKind !== "journal"
  ) {
    return false;
  }
  if (reply.service !== undefined) {
    if (!isRecord(reply.service)) {
      return false;
    }
    if (
      reply.service.pid !== undefined &&
      (typeof reply.service.pid !== "number" || !Number.isFinite(reply.service.pid))
    ) {
      return false;
    }
    if (!isOptionalString(reply.service.unit)) {
      return false;
    }
  }
  return true;
}

async function fetchGatewayLogs(
  opts: LogsRequestOptions,
  gatewayCursor: number | undefined,
  showProgress: boolean,
  params: { limit: number; maxBytes: number; signal?: AbortSignal; follow?: LogsFollowConnection },
): Promise<LogsTailPayload> {
  params.signal?.throwIfAborted();
  const gatewayExtra =
    opts.url?.trim() || !isImplicitLoopbackGatewayConnection(opts.connection)
      ? { progress: showProgress }
      : {
          progress: showProgress,
          clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
          mode: GATEWAY_CLIENT_MODES.BACKEND,
          deviceIdentity: null,
        };
  const payload = await requestLogsTail(
    opts,
    { cursor: gatewayCursor, limit: params.limit, maxBytes: params.maxBytes },
    params.signal ? { ...gatewayExtra, signal: params.signal } : gatewayExtra,
    params.follow,
  );
  params.signal?.throwIfAborted();
  if (!isLogsTailPayload(payload)) {
    throwExpectedCliError(INVALID_LOGS_TAIL_REPLY);
  }
  return payload;
}

function shouldUseLocalLogsFallback(opts: LogsRequestOptions, error: unknown): boolean {
  if (!isLocalGatewayRpcUnavailableError(error)) {
    return false;
  }
  if (typeof opts.url === "string" && opts.url.trim().length > 0) {
    return false;
  }
  const connection = isGatewayTransportError(error) ? error.connectionDetails : opts.connection;
  return isImplicitLoopbackGatewayConnection(connection);
}

function isImplicitLoopbackGatewayConnection(connection: GatewayConnectionDetails): boolean {
  if (connection.urlSource !== "local loopback") {
    return false;
  }
  try {
    return isLoopbackHost(new URL(connection.url).hostname);
  } catch {
    return false;
  }
}

function isLocalGatewayRpcUnavailableError(error: unknown): boolean {
  if (isGatewayTransportError(error)) {
    return error.kind === "closed" || error.kind === "timeout";
  }
  const message = normalizeLowercaseStringOrEmpty(normalizeErrorMessage(error));
  if (readConnectPairingRequiredMessage(message)) {
    return true;
  }
  return isPlainGatewayRequestUnavailableError(message);
}

function isPlainGatewayRequestUnavailableError(message: string): boolean {
  return message.startsWith("gateway closed (") || /^gateway timeout after \d+ms\b/u.test(message);
}

async function readSystemdJournalFallback(params: {
  cursor: string | undefined;
  since: string | undefined;
  limit: number;
  maxBytes: number;
  signal?: AbortSignal;
}): Promise<LogsTailPayload | null> {
  params.signal?.throwIfAborted();
  if (process.platform !== "linux") {
    return null;
  }
  const runtime = await import("./logs-cli.runtime.js");
  params.signal?.throwIfAborted();
  const service = await runtime.readSystemdServiceRuntime(process.env);
  params.signal?.throwIfAborted();
  if (service.status !== "running" || typeof service.pid !== "number") {
    return null;
  }
  const limit = resolveIntegerOption(params.limit, 1, { min: 1, max: LOGS_MAX_LIMIT });
  const maxBytes = resolveIntegerOption(params.maxBytes, 1, { min: 1, max: LOGS_MAX_BYTES });
  const unitOverride = process.env.OPENCLAW_SYSTEMD_UNIT?.trim();
  const unitName = unitOverride
    ? unitOverride.endsWith(".service")
      ? unitOverride
      : `${unitOverride}.service`
    : `${runtime.resolveGatewaySystemdServiceName(process.env.OPENCLAW_PROFILE)}.service`;
  const source = `journalctl --user --boot --user-unit=${unitName} _PID=${service.pid}`;
  const args = [
    "--user",
    "--boot",
    `--user-unit=${unitName}`,
    `_PID=${service.pid}`,
    "--no-pager",
    "--output=cat",
    "--show-cursor",
  ];
  if (typeof params.cursor === "string" && params.cursor.trim().length > 0) {
    args.push(`--after-cursor=${params.cursor}`);
  } else if (params.since) {
    args.push(`--since=${params.since.replace("T", " ").replace("Z", " UTC")}`);
  } else {
    args.push("-n", String(limit));
  }
  const result = await runtime.execFileUtf8Tail("journalctl", args, {
    env: process.env,
    maxBytes,
  });
  params.signal?.throwIfAborted();
  if (result.code !== 0) {
    return null;
  }
  const firstNewline = result.truncated ? result.stdout.indexOf("\n") : -1;
  const output = result.truncated
    ? firstNewline < 0
      ? ""
      : result.stdout.slice(firstNewline + 1)
    : result.stdout;
  const journalLines: string[] = [];
  let journalCursor: string | undefined;
  for (const rawLine of output.split(/\r?\n/u)) {
    if (!rawLine) {
      continue;
    }
    if (rawLine.startsWith(JOURNAL_CURSOR_PREFIX)) {
      journalCursor = rawLine.slice(JOURNAL_CURSOR_PREFIX.length).trim() || journalCursor;
      continue;
    }
    journalLines.push(rawLine);
  }
  const lines = journalLines.length > limit ? journalLines.slice(-limit) : journalLines;
  const redaction = resolveRedactOptions();
  return {
    source,
    sourceKind: "journal",
    service: {
      pid: service.pid,
      unit: unitName,
    },
    cursor: journalCursor ?? params.cursor,
    lines: redactSensitiveLines(lines, redaction),
    truncated: result.truncated || journalLines.length > limit,
    localFallback: true,
  };
}

function formatLogResetNotice(skippedBytes: number | undefined): string {
  return skippedBytes !== undefined && skippedBytes > 0
    ? `Log cursor re-anchored (skipped ${skippedBytes} bytes).`
    : "Log cursor reset (file rotated).";
}

const MAX_FOLLOW_RETRIES = 8;

const FOLLOW_BACKOFF_POLICY = { initialMs: 1_000, maxMs: 30_000, factor: 2, jitter: 0.2 };

function isTransientFollowError(error: unknown): boolean {
  if (isGatewayRestartUnavailableError(error)) {
    return true;
  }
  if (isGatewayTransportError(error)) {
    if (error.kind === "timeout") {
      return true;
    }
    const code = error.code ?? 0;
    return code !== 1008 && !(code >= 4000 && code <= 4999);
  }
  const message = normalizeLowercaseStringOrEmpty(normalizeErrorMessage(error));
  if (readConnectPairingRequiredMessage(message)) {
    return false;
  }
  return isPlainGatewayRequestUnavailableError(message);
}

export function registerLogsCli(program: Command) {
  const logs = program
    .command("logs")
    .description("Tail gateway file logs via RPC")
    .option("--limit <n>", `Max lines to return (up to ${LOGS_MAX_LIMIT})`, "200")
    .option("--max-bytes <n>", `Max bytes to read (up to ${LOGS_MAX_BYTES})`, "250000")
    .option("--follow", "Follow log output", false)
    .option("--interval <ms>", "Polling interval in ms", "1000")
    .option("--json", "Emit JSON log lines", false)
    .option("--plain", "Plain text output (no ANSI styling)", false)
    .option("--no-color", "Disable ANSI colors")
    .option("--local-time", "Display timestamps in local timezone (default)", false)
    .option("--utc", "Display timestamps in UTC", false)
    .addHelpText("after", () => formatDocsHelp("/cli/logs"));

  addGatewayClientOptions(logs);

  logs.action(async (rawOpts: LogsCliOptions) => {
    const signal = getAsyncWorkSignal();
    if (rawOpts.url !== undefined && !rawOpts.url.trim()) {
      throwExpectedCliError("--url must not be blank. Omit it to use the configured Gateway.");
    }
    const localPortOverride = resolveGatewayLocalPortOverride(rawOpts);
    parseLogsTimeoutMs(rawOpts.timeout);
    let config: OpenClawConfig;
    let configUnavailable = false;
    try {
      config = readGatewayDispatchConfig();
    } catch {
      config = {};
      configUnavailable = true;
    }
    const connection = buildGatewayConnectionDetails({
      config,
      url: rawOpts.url,
      localPortOverride,
    });
    const { token, password } = resolveExplicitGatewayAuth(rawOpts);
    const hasExplicitLocalTarget = localPortOverride !== undefined && Boolean(token || password);
    const opts: LogsRequestOptions = {
      ...rawOpts,
      localPortOverride,
      connection,
      ...(configUnavailable ? { config } : {}),
      localConfigUnavailable:
        configUnavailable &&
        !hasExplicitLocalTarget &&
        isImplicitLoopbackGatewayConnection(connection),
    };
    const follow: LogsFollowConnection | undefined = opts.follow ? {} : undefined;
    let gatewayRecovery: GatewayRecoveryState = { kind: "idle" };
    const abortGatewayRecoveryProbe = () => {
      if (gatewayRecovery.kind === "probing") {
        gatewayRecovery.abortController.abort();
        return gatewayRecovery.promise;
      }
      return undefined;
    };
    const writer = createSafeStreamWriter((err, stream) => {
      void abortGatewayRecoveryProbe();
      const code = err.code ?? "EPIPE";
      const target = stream === process.stdout ? "stdout" : "stderr";
      const message = `openclaw logs: output ${target} closed (${code}). Stopping tail.`;
      try {
        clearActiveProgressLine();
        process.stderr.write(`${message}\n`);
      } catch {}
    });
    const logLine = (text: string) => writer.writeLine(process.stdout, text);
    const errorLine = (text: string) => writer.writeLine(process.stderr, text);
    const emitJsonLine = (payload: Record<string, unknown>, toStdErr = false) =>
      writer.write(toStdErr ? process.stderr : process.stdout, `${JSON.stringify(payload)}\n`);
    const interval = resolvePositiveTimerTimeoutMs(
      parseLogsPositiveInt(opts.interval, 1000, "--interval"),
      1000,
    );
    const limit = Math.min(parseLogsPositiveInt(opts.limit, 200, "--limit"), LOGS_MAX_LIMIT);
    const maxBytes = Math.min(
      parseLogsPositiveInt(opts.maxBytes, 250_000, "--max-bytes"),
      LOGS_MAX_BYTES,
    );
    const adjustableLimits = [
      limit < LOGS_MAX_LIMIT && "--limit",
      maxBytes < LOGS_MAX_BYTES && "--max-bytes",
    ]
      .filter(Boolean)
      .join(" or ");
    const truncationNotice = adjustableLimits
      ? `Log tail truncated (increase ${adjustableLimits}).`
      : "Log tail truncated at the maximum line and byte limits.";
    let gatewayCursor: number | undefined;
    let gatewayFile: string | undefined;
    let journalCursor: string | undefined;
    let journalSince: string | undefined;
    let preferJournal = false;
    let first = true;
    let lastSourceIdentity: string | undefined;
    const jsonMode = Boolean(opts.json);
    const emitNotice = (message: string) =>
      jsonMode ? emitJsonLine({ type: "notice", message }) : errorLine(message);
    const pretty = !jsonMode && process.stdout.isTTY && !opts.plain;
    const rich = isRich() && opts.color !== false && !opts.plain;
    if (opts.localTime && opts.utc) {
      throwExpectedCliError("Pass only one of --local-time or --utc.");
    }
    const localTime = !opts.utc;
    const formatLogLine = (raw: string): string => {
      const parsed = parseLogLine(raw);
      if (!parsed) {
        return sanitizeTerminalText(raw);
      }
      const label = sanitizeTerminalText(parsed.subsystem ?? parsed.module ?? parsed.plugin ?? "");
      let time = sanitizeTerminalText(parsed.time ?? "");
      if (time) {
        const date = new Date(time);
        if (!Number.isNaN(date.getTime())) {
          time = pretty
            ? formatTimestamp(date, { style: "short", timeZone: localTime ? undefined : "UTC" })
            : localTime
              ? formatTimestamp(date, { style: "long" })
              : date.toISOString();
        }
      }
      const level = sanitizeTerminalText(parsed.level ?? "");
      let message = parsed.message;
      if (message === "") {
        const positional = Object.entries(safeParseJsonRecord(raw) ?? {}).filter(([key]) =>
          /^\d+$/.test(key),
        );
        const blank =
          positional.length > 0 && positional.every(([, value]) => value === "" || value === null);
        message = blank ? "" : raw;
      }
      message = sanitizeTerminalText(message);
      if (!pretty) {
        return [time, level, label, message].filter(Boolean).join(" ").trim();
      }
      const levelStyle =
        level === "error" || level === "fatal"
          ? theme.error
          : level === "warn"
            ? theme.warn
            : level === "debug" || level === "trace"
              ? theme.muted
              : theme.info;
      const head = [
        colorize(rich, theme.muted, time),
        colorize(rich, levelStyle, level),
        colorize(rich, theme.accent, label),
      ]
        .filter(Boolean)
        .join(" ");
      return [head, colorize(rich, levelStyle, message)].filter(Boolean).join(" ").trim();
    };
    const emitConnectionNotice = (message: string, style: (value: string) => string) =>
      jsonMode
        ? emitJsonLine({ type: "notice", message }, true)
        : errorLine(colorize(rich, style, message));
    if (configUnavailable) {
      emitConnectionNotice(
        `Warning: Configuration could not be read. ${opts.localConfigUnavailable ? "Reading local file logs. " : ""}Run \`${formatCliCommand("openclaw doctor --fix")}\`.`,
        theme.warn,
      );
    }

    const startGatewayRecoveryProbe = () => {
      if (signal?.aborted || !preferJournal || gatewayRecovery.kind !== "idle") {
        return;
      }
      const startedAt = new Date().toISOString();
      const abortController = new AbortController();
      const promise = fetchGatewayLogs(opts, gatewayCursor, false, {
        limit,
        maxBytes,
        signal: signal ? AbortSignal.any([signal, abortController.signal]) : abortController.signal,
        follow,
      }).then(
        (payload): GatewayRecoveryResult => ({ ok: true, payload, startedAt }),
        (error: unknown): GatewayRecoveryResult => ({ ok: false, error }),
      );
      gatewayRecovery = { kind: "probing", promise, abortController };
      void promise.then((result) => {
        gatewayRecovery = { kind: "settled", result };
      });
    };

    const readJournalWhileProbingRecovery = async () => {
      let fallbackError: Error | undefined;
      if (gatewayRecovery.kind === "settled") {
        const result = gatewayRecovery.result;
        gatewayRecovery = { kind: "idle" };
        if (result.ok) {
          return { payload: result.payload, gatewayPollStartedAt: result.startedAt };
        }
        if (!shouldUseLocalLogsFallback(opts, result.error)) {
          throw toStringifiedError(result.error);
        }
        fallbackError = toStringifiedError(result.error);
      }

      const activeProbe = gatewayRecovery.kind === "probing" ? gatewayRecovery.promise : undefined;
      const journalPayload = await readSystemdJournalFallback({
        cursor: journalCursor,
        since: journalSince,
        limit,
        maxBytes,
        signal,
      });
      if (journalPayload) {
        return { payload: journalPayload };
      }
      if (activeProbe) {
        const result = await activeProbe;
        gatewayRecovery = { kind: "idle" };
        if (result.ok) {
          return { payload: result.payload, gatewayPollStartedAt: result.startedAt };
        }
        throw toStringifiedError(result.error);
      }
      throw fallbackError ?? new Error("Active systemd journal unavailable for logs follow");
    };

    let followRetryAttempt = 0;
    try {
      for (;;) {
        if (signal?.aborted) {
          break;
        }
        let payload: LogsTailPayload;
        const showProgress = first && !opts.follow;
        let gatewayPollStartedAt = new Date().toISOString();
        try {
          if (opts.localConfigUnavailable) {
            payload = {
              ...(await readConfiguredLogTail({ cursor: gatewayCursor, limit, maxBytes })),
              sourceKind: "file",
              localFallback: true,
            };
          } else if (preferJournal) {
            startGatewayRecoveryProbe();
            const result = await readJournalWhileProbingRecovery();
            payload = result.payload;
            gatewayPollStartedAt = result.gatewayPollStartedAt ?? gatewayPollStartedAt;
          } else {
            try {
              payload = await fetchGatewayLogs(opts, gatewayCursor, showProgress, {
                limit,
                maxBytes,
                signal,
                follow,
              });
            } catch (error) {
              signal?.throwIfAborted();
              if (!shouldUseLocalLogsFallback(opts, error)) {
                throw error;
              }
              if (opts.follow) {
                const journalPayload = await readSystemdJournalFallback({
                  cursor: journalCursor,
                  since: journalSince,
                  limit,
                  maxBytes,
                  signal,
                });
                if (!journalPayload) {
                  throw error;
                }
                payload = journalPayload;
              } else {
                payload = {
                  ...(await readConfiguredLogTail({ cursor: gatewayCursor, limit, maxBytes })),
                  sourceKind: "file",
                  localFallback: true,
                };
              }
            }
          }
          if (
            gatewayCursor !== undefined &&
            gatewayFile !== undefined &&
            payload.file !== undefined &&
            payload.file !== gatewayFile
          ) {
            gatewayCursor = undefined;
            gatewayPollStartedAt = new Date().toISOString();
            payload = opts.localConfigUnavailable
              ? {
                  ...(await readConfiguredLogTail({ limit, maxBytes })),
                  sourceKind: "file",
                  localFallback: true,
                }
              : await fetchGatewayLogs(opts, gatewayCursor, false, {
                  limit,
                  maxBytes,
                  signal,
                  follow,
                });
          }
        } catch (err) {
          signal?.throwIfAborted();
          if (
            opts.follow &&
            followRetryAttempt < MAX_FOLLOW_RETRIES &&
            isTransientFollowError(err)
          ) {
            followRetryAttempt += 1;
            const backoffMs = computeBackoff(FOLLOW_BACKOFF_POLICY, followRetryAttempt);
            const message = `[logs] gateway disconnected, reconnecting in ${Math.round(backoffMs / 1_000)}s...`;
            if (!emitConnectionNotice(message, theme.warn)) {
              return;
            }
            await delay(backoffMs, undefined, { signal });
            continue;
          }
          const hint = `Hint: run \`${formatCliCommand("openclaw doctor")}\`.`;
          const errorText = redactSensitiveUrlLikeString(formatErrorMessage(err));
          const details = projectGatewayConnectionDetailsForDiagnostics(
            isGatewayTransportError(err) ? err.connectionDetails : opts.connection,
          );
          if (jsonMode) {
            emitJsonLine(
              { type: "error", message: errorText, error: errorText, details, hint },
              true,
            );
          } else if (
            errorLine(colorize(rich, theme.error, errorText)) &&
            errorLine(details.message)
          ) {
            errorLine(colorize(rich, theme.muted, hint));
          }
          defaultRuntime.exit(1, {
            resetStream: jsonMode ? process.stderr : undefined,
          });
          return;
        }
        signal?.throwIfAborted();
        if (
          followRetryAttempt > 0 &&
          !emitConnectionNotice("[logs] gateway reconnected", theme.muted)
        ) {
          return;
        }
        followRetryAttempt = 0;
        const sourceKind = payload.sourceKind ?? (payload.file ? "file" : undefined);
        let sourceIdentity: string | undefined;
        if (sourceKind || payload.file || payload.source) {
          sourceIdentity = JSON.stringify({
            file: payload.file,
            source: payload.source,
            sourceKind,
            servicePid: payload.service?.pid,
            serviceUnit: payload.service?.unit,
            localFallback: payload.localFallback === true ? true : undefined,
          });
        }
        const sourceChanged = sourceIdentity !== undefined && sourceIdentity !== lastSourceIdentity;
        const shouldEmitSourceMetadata = first || sourceChanged;
        const lines = Array.isArray(payload.lines) ? payload.lines : [];
        if (jsonMode) {
          if (shouldEmitSourceMetadata) {
            if (
              !emitJsonLine({
                type: "meta",
                file: payload.file,
                source: payload.source,
                sourceKind: payload.sourceKind ?? (payload.file ? "file" : undefined),
                service: payload.service,
                cursor: payload.cursor,
                size: payload.size,
                localFallback: payload.localFallback === true ? true : undefined,
              })
            ) {
              return;
            }
          }
          for (const line of lines) {
            const parsed = parseLogLine(line);
            if (!emitJsonLine(parsed ? { type: "log", ...parsed } : { type: "raw", raw: line })) {
              return;
            }
          }
        } else {
          if (shouldEmitSourceMetadata && payload.localFallback === true) {
            const notice =
              payload.sourceKind === "journal" ? JOURNAL_FALLBACK_NOTICE : LOCAL_FALLBACK_NOTICE;
            if (!errorLine(colorize(rich, theme.warn, notice))) {
              return;
            }
          }
          if (shouldEmitSourceMetadata) {
            if (payload.sourceKind === "journal" && payload.source) {
              const prefix = pretty ? colorize(rich, theme.muted, "Log source:") : "Log source:";
              if (!logLine(`${prefix} ${sanitizeTerminalText(payload.source)}`)) {
                return;
              }
              if (
                payload.service?.pid !== undefined &&
                !logLine(`Service PID: ${sanitizeTerminalText(String(payload.service.pid))}`)
              ) {
                return;
              }
              if (
                payload.service?.unit &&
                !logLine(`Service Unit: ${sanitizeTerminalText(payload.service.unit)}`)
              ) {
                return;
              }
            } else if (payload.file) {
              const prefix = pretty ? colorize(rich, theme.muted, "Log file:") : "Log file:";
              if (!logLine(`${prefix} ${sanitizeTerminalText(payload.file)}`)) {
                return;
              }
            }
          }
          for (const line of lines) {
            if (!logLine(formatLogLine(line))) {
              return;
            }
          }
        }
        if (payload.truncated && !emitNotice(truncationNotice)) {
          return;
        }
        if (payload.reset && !emitNotice(formatLogResetNotice(payload.skippedBytes))) {
          return;
        }
        if (payload.sourceKind === "journal") {
          preferJournal = true;
          if (typeof payload.cursor === "string" && payload.cursor.trim().length > 0) {
            journalCursor = payload.cursor;
          }
          startGatewayRecoveryProbe();
        } else {
          preferJournal = false;
          gatewayRecovery = { kind: "idle" };
          if (typeof payload.cursor === "number" && Number.isFinite(payload.cursor)) {
            gatewayCursor = payload.cursor;
            gatewayFile = payload.file;
            if (opts.follow) {
              journalCursor = undefined;
              journalSince = gatewayPollStartedAt;
            }
          } else if (typeof payload.cursor === "string" && payload.cursor.trim().length > 0) {
            journalCursor = payload.cursor;
          }
        }
        if (sourceIdentity !== undefined) {
          lastSourceIdentity = sourceIdentity;
        }
        first = false;

        if (!opts.follow) {
          return;
        }
        await delay(interval, undefined, { signal });
      }
    } catch (error) {
      if (!signal?.aborted) {
        throw error;
      }
    } finally {
      await abortGatewayRecoveryProbe();
      follow?.close?.();
      await follow?.closed;
    }
  });
}
