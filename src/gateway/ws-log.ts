import { mapErrorCauseChain } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import { sliceUtf16Safe, truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import chalk from "chalk";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { SESSION_LIST_SOURCES } from "../../packages/gateway-protocol/src/schema/sessions-list.js";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { isVerbose } from "../globals.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { DEFAULT_WS_SLOW_MS, getGatewayWsLogStyle } from "./ws-logging.js";

const LOG_VALUE_LIMIT = 240;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WS_LOG_REDACT_OPTIONS = {
  mode: "tools" as const,
};

let wsLastCompactConnId: string | undefined;
const wsInflightSince = new Map<string, number>();
const MAX_WS_INFLIGHT_TIMINGS = 2000;
const wsLog = createSubsystemLogger("gateway/ws");

const WS_META_SKIP_KEYS = new Set(["connId", "id", "method", "ok", "event"]);
const SESSION_LIST_FILTERS = [
  "activeMinutes",
  "activeOnly",
  "requireLastInteraction",
  "includeGlobal",
  "includeUnknown",
  "excludeSubagents",
  "excludeCron",
  "excludeSystem",
  "configuredAgentsOnly",
  "label",
  "projectId",
  "workspaceDir",
  "group",
  "pinned",
  "boardFace",
  "hasBoard",
  "creatorId",
  "ownerId",
  "involvingMe",
  "profileRelation",
  "involvingProfileId",
  "spawnedBy",
  "agentId",
  "search",
  "archived",
] as const;

/** Request shape only: never log search text, identities, paths, or arbitrary caller tags. */
export function summarizeSessionListForWsLog(input: unknown): Record<string, unknown> {
  const params = isRecord(input) ? input : {};
  return {
    source: SESSION_LIST_SOURCES.find((source) => source === params.source) ?? "unspecified",
    rowMode: ["compact", "dashboard", "sidebar"].find((mode) => mode === params.rowMode) ?? "full",
    limit:
      typeof params.limit === "number" && Number.isSafeInteger(params.limit) && params.limit > 0
        ? params.limit
        : "default",
    offset:
      typeof params.offset === "number" && Number.isSafeInteger(params.offset) && params.offset >= 0
        ? params.offset
        : 0,
    filterKind: SESSION_LIST_FILTERS.filter((key) => params[key] !== undefined).join("+") || "none",
  };
}

function collectWsRestMeta(meta?: Record<string, unknown>, durationMs?: number): string[] {
  const restMeta: string[] = [];
  if (!meta) {
    return restMeta;
  }
  for (const [key, value] of Object.entries(meta)) {
    // Core frame fields are rendered elsewhere; this loop only emits extra
    // metadata so logs stay compact and stable.
    if (value === undefined) {
      continue;
    }
    if (WS_META_SKIP_KEYS.has(key)) {
      continue;
    }
    if (
      key === "pairingLockWait" &&
      !(durationMs !== undefined && durationMs >= DEFAULT_WS_SLOW_MS)
    ) {
      continue;
    }
    restMeta.push(`${chalk.dim(key)}=${formatForLog(value)}`);
  }
  return restMeta;
}

/** Returns true when a frame can produce console output or required timing state. */
function shouldLogWs(direction: "in" | "out", kind: string): boolean {
  if (isVerbose()) {
    return wsLog.isEnabled("info");
  }
  if (kind === "parse-error") {
    return wsLog.isEnabled("warn");
  }
  const recordsTiming = direction === "in" && kind === "req";
  const readsTiming = direction === "out" && kind === "res";
  return (recordsTiming || readsTiming) && wsLog.isEnabled("info");
}

/** Compacts long ids while keeping enough entropy for log correlation. */
function shortId(value: string): string {
  const s = value.trim();
  if (UUID_RE.test(s)) {
    return `${sliceUtf16Safe(s, 0, 8)}…${sliceUtf16Safe(s, -4)}`;
  }
  if (s.length <= 24) {
    return s;
  }
  return `${sliceUtf16Safe(s, 0, 12)}…${sliceUtf16Safe(s, -4)}`;
}

/** Compacts long database paths so refusal holder diagnostics remain within the log value limit. */
function compactDatabasePathForLog(pathname: string): string {
  const s = pathname.trim();
  if (s.length <= 40) {
    return s;
  }
  return `${sliceUtf16Safe(s, 0, 16)}…${sliceUtf16Safe(s, -20)}`;
}

function formatErrorMessageForLog(message: string, record?: unknown): string {
  let text = message.trim();
  if (!text) {
    return "";
  }
  const databasePath =
    isRecord(record) && typeof record.databasePath === "string" ? record.databasePath : undefined;
  if (databasePath && databasePath.length > 40 && text.includes(databasePath)) {
    return text.replace(databasePath, compactDatabasePathForLog(databasePath));
  }
  const statePathMatch = text.match(/OpenClaw state at (\S+)/);
  if (statePathMatch && statePathMatch[1] && statePathMatch[1].length > 40) {
    return text.replace(statePathMatch[1], compactDatabasePathForLog(statePathMatch[1]));
  }
  return text;
}

/** Formats and redacts arbitrary values before they are written to gateway logs. */
export function formatForLog(value: unknown): string {
  try {
    if (value instanceof Error) {
      const combined = mapErrorCauseChain(value, renderSingleErrorForLog)
        .filter(Boolean)
        .join(" <- ");
      if (combined) {
        return redactLogText(combined);
      }
    }
    if (value && typeof value === "object") {
      const rec = value as Record<string, unknown>;
      if (typeof rec.message === "string" && rec.message.trim()) {
        const name = typeof rec.name === "string" ? rec.name.trim() : "";
        const code =
          typeof rec.code === "string" || typeof rec.code === "number" ? String(rec.code) : "";
        const parts = [name, formatErrorMessageForLog(rec.message, rec)].filter(Boolean);
        if (code) {
          parts.push(`code=${code}`);
        }
        return redactLogText(parts.join(": ").trim());
      }
    }
    const str =
      typeof value === "string" || typeof value === "number"
        ? String(value)
        : JSON.stringify(value);
    return str ? redactLogText(str) : "";
  } catch {
    return redactLogText(String(value));
  }
}

/**
 * Formats peer-declared text, such as connect client metadata, for one console line.
 * formatForLog keeps line breaks for intentionally multiline diagnostics, so untrusted
 * fields also drop controls and escapes that could forge entries or drive the terminal.
 */
export function formatPeerTextForLog(value: string): string {
  return sanitizeForLog(formatForLog(value)).replace(/[\u2028\u2029]/gu, "");
}

function redactLogText(text: string): string {
  const redacted = redactSensitiveText(text, WS_LOG_REDACT_OPTIONS);
  return redacted.length > LOG_VALUE_LIMIT
    ? `${truncateUtf16Safe(redacted, LOG_VALUE_LIMIT)}...`
    : redacted;
}

function renderSingleErrorForLog(error: Error): string {
  const parts: string[] = [];
  if (error.name) {
    parts.push(error.name);
  }
  if (error.message) {
    parts.push(formatErrorMessageForLog(error.message, error));
  }
  const codeValue = isRecord(error) ? error.code : undefined;
  const code =
    typeof codeValue === "string" || typeof codeValue === "number" ? String(codeValue) : "";
  if (code) {
    parts.push(`code=${code}`);
  }
  return parts.filter(Boolean).join(": ").trim();
}

/** Extracts small, non-sensitive fields from agent event payloads for WS logs. */
export function summarizeAgentEventForWsLog(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object") {
    return {};
  }
  const rec = payload as Record<string, unknown>;
  const runId = readStringValue(rec.runId);
  const stream = readStringValue(rec.stream);
  const seq = typeof rec.seq === "number" ? rec.seq : undefined;
  const sessionKey = readStringValue(rec.sessionKey);
  const data =
    rec.data && typeof rec.data === "object" ? (rec.data as Record<string, unknown>) : undefined;

  const extra: Record<string, unknown> = {};
  if (runId) {
    extra.run = shortId(runId);
  }
  if (sessionKey) {
    const parsed = parseAgentSessionKey(sessionKey);
    if (parsed) {
      extra.agent = parsed.agentId;
      extra.session = parsed.rest;
    } else {
      extra.session = sessionKey;
    }
  }
  if (stream) {
    extra.stream = stream;
  }
  if (seq !== undefined) {
    extra.aseq = seq;
  }

  if (!data || isIncognitoSessionKey(sessionKey)) {
    return extra;
  }

  if (stream === "assistant") {
    const text = readStringValue(data.text);
    if (text !== undefined) {
      extra.textChars = text.length;
    }
    const mediaCount = resolveSendableOutboundReplyParts({
      mediaUrls: Array.isArray(data.mediaUrls) ? data.mediaUrls : undefined,
    }).mediaCount;
    if (mediaCount > 0) {
      extra.media = mediaCount;
    }
    return extra;
  }

  if (stream === "tool") {
    const phase = readStringValue(data.phase);
    const name = readStringValue(data.name);
    if (phase || name) {
      extra.tool = `${phase ?? "?"}:${name ?? "?"}`;
    }
    const toolCallId = readStringValue(data.toolCallId);
    if (toolCallId) {
      extra.call = shortId(toolCallId);
    }
    const meta = readStringValue(data.meta);
    if (meta !== undefined) {
      extra.metaChars = meta.length;
    }
    if (typeof data.isError === "boolean") {
      extra.err = data.isError;
    }
    return extra;
  }

  if (stream === "lifecycle" || stream === "compaction") {
    const phase = typeof data.phase === "string" ? data.phase : undefined;
    if (phase) {
      extra.phase = phase;
    }
    if (stream === "compaction" && typeof data.outcome === "string") {
      extra.outcome = data.outcome;
    }
    if (typeof data.aborted === "boolean") {
      extra.aborted = data.aborted;
    }
    const error = typeof data.error === "string" ? data.error : undefined;
    if (error?.trimStart()) {
      extra.err = true;
    }
    return extra;
  }

  const reason = typeof data.reason === "string" ? data.reason : undefined;
  if (reason?.trim()) {
    extra.reason = reason;
  }
  return extra;
}

export function logWs(
  direction: "in" | "out",
  kind: string,
  metaInput?: Record<string, unknown> | (() => Record<string, unknown>),
) {
  if (!shouldLogWs(direction, kind)) {
    return;
  }
  const meta = typeof metaInput === "function" ? metaInput() : metaInput;
  const connId = typeof meta?.connId === "string" ? meta.connId : undefined;
  const id = typeof meta?.id === "string" ? meta.id : undefined;
  const inflightKey = connId && id ? `${connId}:${id}` : undefined;
  let durationMs: number | undefined;
  if (direction === "in" && kind === "req" && inflightKey) {
    wsInflightSince.set(inflightKey, Date.now());
    // Unanswered requests must stay bounded in every log style.
    pruneMapToMaxSize(wsInflightSince, MAX_WS_INFLIGHT_TIMINGS);
  } else if (direction === "out" && kind === "res" && inflightKey) {
    const startedAt = wsInflightSince.get(inflightKey);
    wsInflightSince.delete(inflightKey);
    if (startedAt !== undefined) {
      durationMs = Date.now() - startedAt;
    }
  }

  const style = getGatewayWsLogStyle();
  const verbose = isVerbose();
  const compact = verbose && (style === "compact" || style === "auto");
  const ok = typeof meta?.ok === "boolean" ? meta.ok : undefined;
  if (!verbose) {
    if (kind === "parse-error") {
      const errorMsg = typeof meta?.error === "string" ? formatForLog(meta.error) : undefined;
      wsLog.warn(
        [
          `${chalk.redBright("✗")} ${chalk.bold("parse-error")}`,
          errorMsg ? `${chalk.dim("error")}=${errorMsg}` : undefined,
          `${chalk.dim("conn")}=${chalk.gray(shortId(connId ?? "?"))}`,
        ]
          .filter((t): t is string => Boolean(t))
          .join(" "),
      );
      return;
    }
    if (direction !== "out" || kind !== "res") {
      return;
    }
  } else if (compact && kind === "req" && direction === "in" && connId && id) {
    return;
  }

  const level =
    !verbose && ok === true && !(typeof durationMs === "number" && durationMs >= DEFAULT_WS_SLOW_MS)
      ? "debug"
      : "info";
  if (!wsLog.isEnabled(level)) {
    return;
  }

  const combined = !verbose || (compact && (kind === "req" || kind === "res"));
  const arrow = combined ? "⇄" : direction === "in" ? "←" : "→";
  const arrowColor = combined
    ? chalk.yellowBright
    : direction === "in"
      ? chalk.greenBright
      : chalk.cyanBright;
  const headline = readStringValue(
    kind === "req" || kind === "res" ? meta?.method : kind === "event" ? meta?.event : undefined,
  );
  const restMeta = collectWsRestMeta(meta, durationMs);
  const trailing: string[] = [];
  if (connId && (!compact || connId !== wsLastCompactConnId)) {
    trailing.push(`${chalk.dim("conn")}=${chalk.gray(shortId(connId))}`);
    if (compact) {
      wsLastCompactConnId = connId;
    }
  }
  if (id) {
    trailing.push(`${chalk.dim("id")}=${chalk.gray(shortId(id))}`);
  }

  wsLog[level](
    [
      `${arrowColor(arrow)} ${chalk.bold(kind)}`,
      kind === "res" && ok !== undefined
        ? ok
          ? chalk.greenBright("✓")
          : chalk.redBright("✗")
        : undefined,
      headline ? chalk.bold(headline) : undefined,
      typeof durationMs === "number" ? chalk.dim(`${durationMs}ms`) : undefined,
      ...restMeta,
      ...trailing,
    ]
      .filter(Boolean)
      .join(" "),
  );
}
