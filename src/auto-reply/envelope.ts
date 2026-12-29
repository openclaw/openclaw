import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveUserTimezone } from "../agents/date-time.js";
import { normalizeChatType } from "../channels/chat-type.js";
import { resolveSenderLabel, type SenderLabelParams } from "../channels/sender-label.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  resolveTimezone,
  formatUtcTimestamp,
  formatZonedTimestamp,
} from "../infra/format-time/format-datetime.ts";
import { formatTimeAgo } from "../infra/format-time/format-relative.ts";

export type AgentEnvelopeParams = {
  channel: string;
  from?: string;
  timestamp?: number | Date;
  host?: string;
  ip?: string;
  body: string;
  previousTimestamp?: number | Date;
  envelope?: EnvelopeFormatOptions;
};

export type EnvelopeFormatOptions = {
  timezone?: string;
  includeTimestamp?: boolean;
  includeElapsed?: boolean;
  userTimezone?: string;
};

function sanitizeEnvelopeHeaderPart(value: string): string {
  return value.replaceAll("[", "(").replaceAll("]", ")").replace(/\s+/g, " ").trim();
}

export function resolveEnvelopeFormatOptions(cfg?: OpenClawConfig): EnvelopeFormatOptions {
  const defaults = cfg?.agents?.defaults;
  const configuredTimezone = normalizeOptionalString(defaults?.userTimezone);
  return {
    timezone: configuredTimezone ? (resolveTimezone(configuredTimezone) ?? "local") : undefined,
    includeTimestamp: true,
    includeElapsed: true,
    userTimezone: defaults?.userTimezone,
  };
}

function resolveEnvelopeTimezone(
  options?: EnvelopeFormatOptions,
): { mode: "utc" } | { mode: "local" } | { mode: "iana"; timeZone: string } {
  const trimmed = normalizeOptionalString(options?.timezone);
  if (!trimmed) {
    return { mode: "local" };
  }
  const lowered = trimmed.toLowerCase();
  if (lowered === "utc" || lowered === "gmt") {
    return { mode: "utc" };
  }
  if (lowered === "local" || lowered === "host") {
    return { mode: "local" };
  }
  if (lowered === "user") {
    return { mode: "iana", timeZone: resolveUserTimezone(options?.userTimezone) };
  }
  const explicit = resolveTimezone(trimmed);
  return explicit ? { mode: "iana", timeZone: explicit } : { mode: "utc" };
}

let utcWeekdayFormatter: Intl.DateTimeFormat | undefined;

export function formatAgentEnvelopeTimestamp(
  ts: number | Date | undefined,
  options?: EnvelopeFormatOptions,
): string | undefined {
  if (ts === undefined || options?.includeTimestamp === false) {
    return undefined;
  }
  const date = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  const zone = resolveEnvelopeTimezone(options);
  if (zone.mode !== "utc") {
    return formatZonedTimestamp(date, {
      timeZone: zone.mode === "iana" ? zone.timeZone : undefined,
      displaySeconds: true,
      displayWeekday: true,
    });
  }
  const formatted = formatUtcTimestamp(date, { displaySeconds: true });
  utcWeekdayFormatter ??= new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" });
  return `${utcWeekdayFormatter.format(date)} ${formatted}`;
}

export function formatAgentEnvelope(params: AgentEnvelopeParams): string {
  const channel = sanitizeEnvelopeHeaderPart(normalizeOptionalString(params.channel) || "Channel");
  const parts: string[] = [channel];
  let elapsed: string | undefined;
  if (params.envelope?.includeElapsed !== false && params.timestamp && params.previousTimestamp) {
    const currentMs =
      params.timestamp instanceof Date ? params.timestamp.getTime() : params.timestamp;
    const previousMs =
      params.previousTimestamp instanceof Date
        ? params.previousTimestamp.getTime()
        : params.previousTimestamp;
    const elapsedMs = currentMs - previousMs;
    elapsed =
      Number.isFinite(elapsedMs) && elapsedMs >= 0
        ? formatTimeAgo(elapsedMs, { suffix: false })
        : undefined;
  }
  const from = normalizeOptionalString(params.from);
  if (from) {
    const fromLabel = sanitizeEnvelopeHeaderPart(from);
    parts.push(elapsed ? `${fromLabel} +${elapsed}` : fromLabel);
  } else if (elapsed) {
    parts.push(`+${elapsed}`);
  }
  for (const value of [params.host, params.ip]) {
    const normalized = normalizeOptionalString(value);
    if (normalized) {
      parts.push(sanitizeEnvelopeHeaderPart(normalized));
    }
  }
  const ts = formatAgentEnvelopeTimestamp(params.timestamp, params.envelope);
  if (ts) {
    parts.push(ts);
  }
  const header = `[${parts.join(" ")}]`;
  return `${header} ${params.body}`;
}

export function formatInboundEnvelope(params: {
  channel: string;
  from: string;
  body: string;
  timestamp?: number | Date;
  chatType?: string;
  senderLabel?: string;
  sender?: SenderLabelParams;
  previousTimestamp?: number | Date;
  envelope?: EnvelopeFormatOptions;
  fromMe?: boolean;
}): string {
  const chatType = normalizeChatType(params.chatType);
  const isDirect = !chatType || chatType === "direct";
  const resolvedSenderRaw =
    normalizeOptionalString(params.senderLabel) || resolveSenderLabel(params.sender ?? {});
  const resolvedSender = resolvedSenderRaw ? sanitizeEnvelopeHeaderPart(resolvedSenderRaw) : "";
  const label = sanitizeEnvelopeHeaderPart(normalizeOptionalString(params.from) || "");
  const idMarkerIndex = label.search(/\s+id:/i);
  const displayLabel = idMarkerIndex > 0 ? label.slice(0, idMarkerIndex).trim() : label;
  const directSender = displayLabel.includes(":") ? "(sender)" : displayLabel;
  const bodyLabel = isDirect ? (params.fromMe ? "(self)" : directSender) : resolvedSender;
  return formatAgentEnvelope({
    channel: params.channel,
    from: params.from,
    timestamp: params.timestamp,
    previousTimestamp: params.previousTimestamp,
    envelope: params.envelope,
    body: bodyLabel ? `${bodyLabel}: ${params.body}` : params.body,
  });
}

export function formatInboundFromLabel(params: {
  isGroup: boolean;
  groupLabel?: string;
  groupId?: string;
  directLabel: string;
  directId?: string;
  groupFallback?: string;
}): string {
  const label = params.isGroup
    ? normalizeOptionalString(params.groupLabel) || params.groupFallback || "Group"
    : params.directLabel.trim();
  const id = (params.isGroup ? params.groupId : params.directId)?.trim();
  return id && (params.isGroup || id !== label) ? `${label} id:${id}` : label;
}
