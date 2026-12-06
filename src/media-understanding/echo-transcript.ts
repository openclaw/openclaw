import { createHash } from "node:crypto";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { MsgContext } from "../auto-reply/templating.js";
import type { OpenClawConfig } from "../config/types.js";
import { logVerbose, shouldLogVerbose } from "../globals.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { isDeliverableMessageChannel } from "../utils/message-channel.js";

// The message runtime is heavy and only needed when echo delivery actually
// proceeds to a deliverable channel.
const loadMessageRuntime = createLazyRuntimeModule(() => import("../channels/message/runtime.js"));

/** Default operator-visible transcript echo format for preflight audio transcription. */
export const DEFAULT_ECHO_TRANSCRIPT_FORMAT = '📝 "{transcript}"';

// Authority comes from the message sender, so the label claims no authorship and no trust level.
export const AUDIO_TRANSCRIPT_LABEL =
  "[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]";

// Stored history keeps this earlier label, so memory projection must recognize it too.
export const LEGACY_AUDIO_TRANSCRIPT_LABEL = "[Audio transcript (machine-generated, untrusted)]";

const AUDIO_TRANSCRIPT_LABEL_PREFIXES = [
  `${AUDIO_TRANSCRIPT_LABEL}: `,
  `${LEGACY_AUDIO_TRANSCRIPT_LABEL}: `,
] as const;

export function formatAudioTranscriptForAgent(transcript: string): string {
  return `${AUDIO_TRANSCRIPT_LABEL}: ${JSON.stringify(transcript)}`;
}

/**
 * Reads one JSON string literal starting at `start`, so a framed transcript can
 * be recognized inside a composed message instead of only as the whole message.
 */
function readQuotedJsonString(line: string, start: number): { value: string; next: number } | null {
  if (line[start] !== '"') {
    return null;
  }
  let index = start + 1;
  while (index < line.length) {
    if (line[index] === "\\") {
      index += 2;
      continue;
    }
    if (line[index] === '"') {
      try {
        const parsed: unknown = JSON.parse(line.slice(start, index + 1));
        return typeof parsed === "string" ? { value: parsed, next: index + 1 } : null;
      } catch {
        return null;
      }
    }
    index += 1;
  }
  return null;
}

/**
 * Replaces each labeled audio transcript segment with the spoken text.
 *
 * The label is OpenClaw's own wrapper, not something the sender said, so memory
 * projection must not keep it. Channels compose it with other content — Slack
 * appends the raw body, Matrix prepends it — and projection runs after the
 * whitespace normalization that flattens a message onto one line, so the label
 * is matched wherever it starts and whatever surrounds it is preserved. A
 * decoded transcript has its own line breaks flattened, because the export
 * splits one line per segment. Text without a recognizable transcript segment
 * comes back unchanged.
 */
export function stripAudioTranscriptLabelsForMemory(text: string): string {
  let result = "";
  let cursor = 0;
  let changed = false;
  for (;;) {
    let matchAt = -1;
    let matchPrefix: string | undefined;
    for (const prefix of AUDIO_TRANSCRIPT_LABEL_PREFIXES) {
      const at = text.indexOf(prefix, cursor);
      if (at !== -1 && (matchAt === -1 || at < matchAt)) {
        matchAt = at;
        matchPrefix = prefix;
      }
    }
    if (matchAt === -1 || matchPrefix === undefined) {
      return changed ? result + text.slice(cursor) : text;
    }
    const quoted = readQuotedJsonString(text, matchAt + matchPrefix.length);
    if (quoted === null) {
      // Not a transcript this code can read: keep the label and look past it.
      result += text.slice(cursor, matchAt + matchPrefix.length);
      cursor = matchAt + matchPrefix.length;
      continue;
    }
    result += text.slice(cursor, matchAt) + quoted.value.replace(/\s+/g, " ").trim();
    cursor = quoted.next;
    changed = true;
  }
}

/**
 * Projects the export segments of one message without changing how many the
 * export carries.
 *
 * Ingestion receipts identify a message by its segment: an earlier release
 * recorded them against the labeled text, and Dreaming may have consumed only
 * the segments that existed then. The spoken text is therefore redistributed
 * into the original segment capacities instead of being re-wrapped by length,
 * so a receipt recorded for any segment still matches and the cleaned export
 * never repeats a tail it already contains.
 */
export function projectAudioTranscriptSegmentsForMemory(
  segments: readonly string[],
  label = "User",
): readonly string[] {
  if (
    !segments.some((segment) => AUDIO_TRANSCRIPT_LABEL_PREFIXES.some((p) => segment.includes(p)))
  ) {
    return segments;
  }
  // Continuation segments repeat the role prefix, so project the bodies and put
  // the prefix back on every segment the export keeps.
  const prefix = `${label}: `;
  const bodies = segments.map((segment) =>
    segment.startsWith(prefix) ? segment.slice(prefix.length) : segment,
  );
  // Export segments are trimmed, so the space that separated them is gone and
  // joining has to put it back.
  const joined = bodies.join(" ");
  const projected = stripAudioTranscriptLabelsForMemory(joined);
  if (projected === joined) {
    return segments;
  }
  const projectedSegments: string[] = [];
  let cursor = 0;
  for (const body of bodies) {
    if (cursor >= projected.length) {
      break;
    }
    const limit = Math.min(cursor + body.length, projected.length);
    let splitAt = limit;
    if (limit < projected.length) {
      for (let index = limit; index > cursor; index -= 1) {
        if (projected[index] === " ") {
          splitAt = index;
          break;
        }
      }
    }
    const segmentBody = projected.slice(cursor, splitAt).trim();
    if (segmentBody) {
      projectedSegments.push(`${prefix}${segmentBody}`);
    }
    cursor = splitAt;
    while (projected[cursor] === " ") {
      cursor += 1;
    }
  }
  return projectedSegments;
}

const TELEGRAM_TRANSCRIPT_ECHO_INTENT_PREFIX = "transcript-echo:v1:";
const TELEGRAM_TRANSCRIPT_ECHO_COMPLETION_RETENTION = {
  idPrefix: TELEGRAM_TRANSCRIPT_ECHO_INTENT_PREFIX,
  maxAgeMs: 24 * 60 * 60_000,
  maxEntries: 2_000,
} as const;

/** Sends a transcript echo back to the originating deliverable chat. */
export async function sendTranscriptEcho(params: {
  ctx: MsgContext;
  cfg: OpenClawConfig;
  transcript: string;
  format?: string;
  logSuccess?: boolean;
  failureLogPrefix?: string;
}): Promise<void> {
  const { ctx, cfg, transcript } = params;
  const channel = ctx.Provider ?? ctx.Surface ?? "";
  const to = ctx.OriginatingTo ?? ctx.From ?? "";

  if (!channel || !to) {
    if (shouldLogVerbose()) {
      logVerbose("media: echo-transcript skipped (no channel/to resolved from ctx)");
    }
    return;
  }

  const normalizedChannel = normalizeLowercaseStringOrEmpty(channel);
  if (!isDeliverableMessageChannel(normalizedChannel)) {
    if (shouldLogVerbose()) {
      logVerbose(
        `media: echo-transcript skipped (channel "${normalizedChannel}" is not deliverable)`,
      );
    }
    return;
  }

  // Function replacer keeps `$` sequences in the transcript literal instead of
  // being parsed as String.prototype.replace substitution patterns.
  const text = (params.format ?? DEFAULT_ECHO_TRANSCRIPT_FORMAT).replace(
    "{transcript}",
    () => transcript,
  );
  let deliveryIntentId: string | undefined;
  if (normalizedChannel === "telegram") {
    const echoAccountId = ctx.AccountId;
    const echoMessageSid = ctx.MessageSid;
    const accountId = echoAccountId?.trim();
    const chatId = to
      .trim()
      .replace(/^telegram:/iu, "")
      .replace(/^(?:group|user):/iu, "")
      .replace(/:(?:direct-)?topic:[^:]+$/iu, "")
      .trim()
      .toLowerCase();
    const messageSid = echoMessageSid?.trim();
    if (accountId && chatId && !/\s/u.test(chatId) && messageSid) {
      const identity = JSON.stringify([accountId, chatId, messageSid]);
      const digest = createHash("sha256").update(identity).digest("hex");
      deliveryIntentId = `${TELEGRAM_TRANSCRIPT_ECHO_INTENT_PREFIX}${digest}`;
    }
  }

  try {
    const { sendDurableMessageBatchCore } = await loadMessageRuntime();
    const send = await sendDurableMessageBatchCore({
      cfg,
      channel: normalizedChannel,
      to,
      accountId: ctx.AccountId ?? undefined,
      threadId: ctx.MessageThreadId ?? undefined,
      payloads: [{ text }],
      bestEffort: !deliveryIntentId,
      durability: deliveryIntentId ? "required" : "best_effort",
      ...(deliveryIntentId
        ? {
            deliveryIntentId,
            completionRetention: TELEGRAM_TRANSCRIPT_ECHO_COMPLETION_RETENTION,
          }
        : {}),
    });
    if (send.status === "failed") {
      throw send.error;
    }
    if ((params.logSuccess ?? true) && shouldLogVerbose()) {
      logVerbose(`media: echo-transcript sent to ${normalizedChannel}/${to}`);
    }
  } catch (err) {
    const prefix = params.failureLogPrefix ?? "media: echo-transcript delivery failed";
    logVerbose(`${prefix}: ${String(err)}`);
  }
}
