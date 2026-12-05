import { asNullableRecord, asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { JSX } from "@solidjs/web";
import { createMemo, For, Show, useContext } from "solid-js";
import { readDisplayCost } from "../../../../../src/shared/usage-cost-display.js";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import type { MessageGroup } from "../../../lib/chat/chat-types.ts";
import { formatDurationCompact } from "../../../lib/format-duration.ts";
import { formatCompactTokenCount, formatTimeAgo } from "../../../lib/format.ts";
import { formatCost, formatNumber, formatPartialCost } from "../../../lib/reactive/format.ts";
import { getLocale, registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { readVisibleTime } from "../../../lib/reactive/visible-clock.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";

registerEnglishCatalog(registerChatMessageMetadataEnglish);

const CHAT_RELATIVE_TIMESTAMP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CHAT_RELATIVE_TIMESTAMP_FUTURE_SKEW_MS = 2 * 60 * 1000;
const timestampFormats = {
  calendar: {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  },
  day: { month: "short", day: "numeric" },
  year: { month: "short", day: "numeric", year: "numeric" },
  context: {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  },
} satisfies Record<string, Intl.DateTimeFormatOptions>;
const timestampFormatters = new Map<keyof typeof timestampFormats, Intl.DateTimeFormat>();
let timestampFormatterMinute: number | undefined;
let timestampFormatterLocale: string | undefined;

function formatTimestamp(date: Date, format: keyof typeof timestampFormats, nowMs = Date.now()) {
  const minute = Math.floor(nowMs / 60_000);
  const locale = getLocale();
  if (timestampFormatterMinute !== minute || timestampFormatterLocale !== locale) {
    timestampFormatters.clear();
    // Locale changes apply immediately; system timezone changes apply in the next minute.
    timestampFormatterMinute = minute;
    timestampFormatterLocale = locale;
  }
  let formatter = timestampFormatters.get(format);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, timestampFormats[format]);
    timestampFormatters.set(format, formatter);
  }
  return formatter.format(date);
}

// Shared relative-time copy is lowercase for mid-sentence use ("Updated just now");
// the chat footer shows it alone, so it starts with a capital ("Just now").
function capitalizeStandaloneLabel(value: string): string {
  return value.charAt(0).toLocaleUpperCase(getLocale()) + value.slice(1);
}

function prepareTimestamp(timestamp: number) {
  const date = new Date(timestamp);
  const valid = Number.isFinite(date.getTime());
  let label: string;
  if (valid) {
    label = formatTimestamp(date, "calendar");
  } else {
    label = t("chat.messages.unknownDate");
  }
  return { dateTime: valid ? date.toISOString() : "", label };
}

function relativeTimestampLabel(timestamp: number, label: string) {
  const date = new Date(timestamp);
  const valid = Number.isFinite(date.getTime());
  const nowMs = Date.now();
  const ageMs = nowMs - date.getTime();
  // Slightly-future messages clamp to "Just now"; older or distant-future ones use a date.
  return !valid
    ? label
    : ageMs >= -CHAT_RELATIVE_TIMESTAMP_FUTURE_SKEW_MS && ageMs < CHAT_RELATIVE_TIMESTAMP_MAX_AGE_MS
      ? capitalizeStandaloneLabel(formatTimeAgo(Math.max(0, ageMs)))
      : formatTimestamp(
          date,
          date.getFullYear() === new Date(nowMs).getFullYear() ? "day" : "year",
          nowMs,
        );
}

function TimestampTime(props: { view: { dateTime: string; relativeLabel: string } }) {
  // Usage-only refreshes must leave the native timestamp attributes untouched.
  const dateTime = createMemo(() => props.view.dateTime);
  return (
    <time class="chat-group-timestamp" datetime={dateTime()} aria-live="off">
      {props.view.relativeLabel}
    </time>
  );
}

export function ChatTimestamp(props: { timestamp: number; metadata?: JSX.Element[] }) {
  const presented = useContext(ContentPresentation);
  const timestamp = createMemo(() => props.timestamp);
  const calendar = createMemo(() => prepareTimestamp(timestamp()));
  const view = createMemo(() => {
    // Refresh relative copy without invalidating the surrounding message or Markdown.
    if (presented()) {
      readVisibleTime(60_000);
    }
    return {
      ...calendar(),
      relativeLabel: relativeTimestampLabel(timestamp(), calendar().label),
    };
  });
  const contextLabel = createMemo(
    () => {
      const title = calendar().dateTime
        ? formatTimestamp(new Date(timestamp()), "context")
        : calendar().label;
      return t("chat.messages.contextFor", { timestamp: title });
    },
    { lazy: true },
  );
  const hasMetadata = () => Boolean(props.metadata?.length);
  return (
    <openclaw-tooltip
      class="msg-meta"
      prop:openOnClick={hasMetadata()}
      prop:content={hasMetadata() ? "" : view().label}
    >
      <Show when={hasMetadata()} fallback={<TimestampTime view={view()} />}>
        <button type="button" class="msg-meta__summary" aria-label={contextLabel()}>
          <TimestampTime view={view()} />
        </button>
      </Show>
      <Show when={hasMetadata()}>
        <span slot="content" class="msg-meta__details">
          <span class="msg-meta__time">{view().label}</span>
          {props.metadata}
        </span>
      </Show>
    </openclaw-tooltip>
  );
}

type GroupMeta = {
  usageUnavailable?: true;
  generationTokensPerSecond?: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost?: number;
  incompleteCost?: boolean;
  model: string | null;
  contextPercent: number | null;
};

export function extractGroupMeta(
  group: MessageGroup,
  contextWindow: number | null,
): GroupMeta | null {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let cost: number | undefined;
  let incompleteCost = false;
  let hasCostStatus = false;
  let model: string | null = null;
  let hasUsage = false;
  let maxPromptTokens = 0;
  let maxLegacyPromptTokens = 0;
  let hasContextUsage = false;
  let usageUnavailable = false;
  let generationTokensPerSecond: number | undefined;

  for (const { message } of group.messages) {
    // SAFETY: Grouped transcript entries are admitted message objects; the role is checked below.
    const m = message as Record<string, unknown>;
    if (m.role !== "assistant") {
      continue;
    }
    if (typeof m.model === "string" && m.model !== "gateway-injected") {
      model = m.model;
    }
    const usageRecord = asNullableRecord(m.usage);
    // SAFETY: Gateway display projection validates numeric usage, including the generation rate.
    const usage = usageRecord as Record<string, number> | null;
    // The metric belongs to the last call; don't carry a previous step's rate forward.
    generationTokensPerSecond =
      group.isStreaming || m.stopReason === "error" || m.stopReason === "aborted"
        ? undefined
        : usage?.generationTokensPerSecond;
    const observation = readDisplayCost(usageRecord, m.cost);
    hasCostStatus ||= observation.status !== undefined;
    incompleteCost ||=
      observation.status === "partial" ||
      observation.status === "unavailable" ||
      (observation.tokensUnavailable && !observation.status);
    if (observation.measured !== undefined) {
      cost = (cost ?? 0) + observation.measured;
    }
    if (observation.tokensUnavailable) {
      usageUnavailable = true;
      continue;
    }
    if (usage) {
      hasUsage = true;
      const callInput = usage.input ?? usage.inputTokens ?? 0;
      const callOutput = usage.output ?? usage.outputTokens ?? 0;
      const callCacheRead = usage.cacheRead ?? usage.cache_read_input_tokens ?? 0;
      const callCacheWrite = usage.cacheWrite ?? usage.cache_creation_input_tokens ?? 0;
      input += callInput;
      output += callOutput;
      cacheRead += callCacheRead;
      cacheWrite += callCacheWrite;
      // A context marker holds the latest call; the counters may cover a whole multi-call turn.
      const context = asOptionalRecord(usageRecord?.contextUsage);
      if (context?.state === "available" && typeof context.promptTokens === "number") {
        hasContextUsage = true;
        maxPromptTokens = Math.max(maxPromptTokens, context.promptTokens);
      } else if (context?.state === "unavailable") {
        hasContextUsage = true;
      } else {
        maxLegacyPromptTokens = Math.max(
          maxLegacyPromptTokens,
          callInput + callCacheRead + callCacheWrite,
        );
      }
    }
  }

  if (usageUnavailable) {
    return {
      usageUnavailable: true,
      ...(hasCostStatus && cost !== undefined ? { cost, incompleteCost } : {}),
      generationTokensPerSecond,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      model,
      contextPercent: null,
    };
  }
  if (!hasUsage && !model) {
    return null;
  }

  // Legacy counters are an estimate only when the group has no explicit context snapshots.
  const promptTokens = hasContextUsage ? maxPromptTokens : maxLegacyPromptTokens;
  const contextPercent =
    contextWindow && promptTokens > 0
      ? Math.min(Math.round((promptTokens / contextWindow) * 100), 100)
      : null;

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    cost,
    incompleteCost,
    model,
    contextPercent,
    generationTokensPerSecond,
  };
}

const TOKEN_FIELDS = [
  ["input", "↑", "msg-meta__tokens"],
  ["output", "↓", "msg-meta__tokens"],
  ["generationTokensPerSecond", "", "msg-meta__rate"],
  ["cacheRead", "R", "msg-meta__cache"],
  ["cacheWrite", "W", "msg-meta__cache"],
] as const;

function MessageMetadata(props: { meta: GroupMeta | null; duration: string | undefined }) {
  return (
    <>
      <Show when={props.duration}>
        <span class="msg-meta__duration">
          {t("chat.messages.turnDuration", { duration: props.duration ?? "" })}
        </span>
      </Show>
      <Show when={props.meta?.usageUnavailable}>
        <span class="msg-meta__tokens">
          {t(
            props.meta?.cost === undefined
              ? "chat.messages.usageUnavailable"
              : "chat.messages.tokenUsageUnavailable",
          )}
        </span>
      </Show>
      <For each={TOKEN_FIELDS} keyed={(entry) => entry[0]}>
        {(entry) => (
          <Show when={props.meta?.[entry()[0]]}>
            {(value) => (
              <span class={entry()[2]}>
                {entry()[0] === "generationTokensPerSecond"
                  ? t("chat.messages.generationRate", {
                      rate: formatNumber(value(), { maximumSignificantDigits: 3 }),
                    })
                  : entry()[1] + formatCompactTokenCount(value())}
              </span>
            )}
          </Show>
        )}
      </For>
      <Show when={props.meta && (props.meta.cost !== undefined || props.meta.incompleteCost)}>
        <span class="msg-meta__cost">
          {props.meta?.cost === undefined
            ? t("chat.messages.costUnknown")
            : props.meta.incompleteCost
              ? formatPartialCost(props.meta.cost)
              : formatCost(props.meta.cost)}
        </span>
      </Show>
      <Show when={props.meta && props.meta.contextPercent !== null}>
        <span
          class={[
            "msg-meta__ctx",
            {
              "msg-meta__ctx--danger": (props.meta?.contextPercent ?? 0) >= 90,
              "msg-meta__ctx--warn":
                (props.meta?.contextPercent ?? 0) >= 75 && (props.meta?.contextPercent ?? 0) < 90,
            },
          ]}
        >
          {props.meta?.contextPercent}
          {"% ctx"}
        </span>
      </Show>
      <Show when={props.meta?.model}>
        <span class="msg-meta__model">{props.meta?.model?.split("/").pop()}</span>
      </Show>
    </>
  );
}

export function MessageMeta(props: {
  timestamp: number;
  meta: GroupMeta | null;
  durationMs?: number;
}) {
  const duration = createMemo(() => formatDurationCompact(props.durationMs));
  const hasMetadata = () =>
    duration() ||
    (props.meta &&
      Boolean(
        props.meta.usageUnavailable ||
        props.meta.generationTokensPerSecond ||
        props.meta.input ||
        props.meta.output ||
        props.meta.cacheRead ||
        props.meta.cacheWrite ||
        props.meta.cost !== undefined ||
        props.meta.incompleteCost ||
        props.meta.contextPercent !== null ||
        props.meta.model,
      ));
  const metadata = createMemo(() =>
    hasMetadata() ? [<MessageMetadata meta={props.meta} duration={duration()} />] : undefined,
  );
  return <ChatTimestamp timestamp={props.timestamp} metadata={metadata()} />;
}
