import { flattenMarkdownToPlainText } from "@openclaw/normalization-core/markdown-plain-text";
import { err, type Result } from "@openclaw/normalization-core/result";
import { sliceUtf16Safe, truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../packages/gateway-protocol/src/index.js";
import type { SessionEntry } from "../config/sessions.js";
import type { SubsystemLogger } from "../logging/subsystem.js";
import { warnMentionInboxDeprecation } from "../plugins/compat/mention-inbox-deprecation.js";
import type { MentionCommittedInput, MentionInboxOptions } from "./mention-inbox.types.js";
import { deriveSessionTitle } from "./session-utils-core.js";

export function deprecatedMentionInboxError(
  method: "list" | "dismiss" | "recordCommittedInput" | "invalidate",
): ErrorShape {
  warnMentionInboxDeprecation(method);
  return errorShape(
    ErrorCodes.UNAVAILABLE,
    `mentionInbox.${method} is unavailable; await mentionInbox.${method}Async instead.`,
  );
}

export function publishMentionDeliveryFailure(
  params: Pick<MentionInboxOptions, "gatewayInstanceId" | "broadcastToConnIds">,
  input: MentionCommittedInput,
  connections: Set<string>,
  cause: unknown,
): Error {
  const failure = new Error(
    "Your message was posted, but mention notifications could not be delivered. Reload the Inbox before retrying.",
    { cause },
  );
  if (connections.size) {
    params.broadcastToConnIds(
      "mentions.failed",
      {
        gatewayInstanceId: params.gatewayInstanceId,
        sessionKey: input.sessionKey,
        agentId: input.agentId,
        messageId: input.messageId,
        errorMessage: failure.message,
      },
      connections,
    );
  }
  return failure;
}

export function formatMentionSessionTitle(entry: SessionEntry | undefined): string {
  return (
    truncateUtf16Safe(
      (deriveSessionTitle(entry) ?? "Conversation")
        .replace(/[\p{Cc}\p{Cf}]/gu, " ")
        .replace(/\s+/gu, " ")
        .trim(),
      256,
    ) || "Conversation"
  );
}

const MENTION_EXCERPT_MAX = 280;
const MENTION_CONTEXT_SOURCE_MAX = 1_024;
const MENTION_PLACEHOLDER = "Q9openclawmention9Q";

function plainMentionText(text: string): string {
  return flattenMarkdownToPlainText(text)
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function formatMentionExcerpt(excerpt: string | undefined): string | undefined {
  return excerpt
    ? truncateUtf16Safe(plainMentionText(truncateUtf16Safe(excerpt, 2_048)), MENTION_EXCERPT_MAX)
    : undefined;
}

/** Preserve selected labels through Markdown flattening; identical names are not identities. */
export function formatMentionPreview(
  text: string,
  spans: NonNullable<MentionCommittedInput["mentionSpans"]>,
  profileId: string,
) {
  const own = spans.find((span) => span.profileId === profileId);
  if (!own) {
    return undefined;
  }
  const from = Math.max(0, own.start - MENTION_CONTEXT_SOURCE_MAX);
  const to = Math.min(text.length, own.end + MENTION_CONTEXT_SOURCE_MAX);
  const window = text.slice(from, to);
  if (plainMentionText(window).includes(MENTION_PLACEHOLDER)) {
    return undefined;
  }
  const selections = spans
    .filter((span) => span.start >= from && span.end <= to)
    .toSorted((a, b) => a.start - b.start);
  let marked = "";
  let cursor = from;
  for (const [index, span] of selections.entries()) {
    if (span.start < cursor || span.end <= span.start) {
      return undefined;
    }
    marked += sliceUtf16Safe(text, cursor, span.start) + MENTION_PLACEHOLDER + index + "Q";
    cursor = span.end;
  }
  const flat = plainMentionText(marked + sliceUtf16Safe(text, cursor, to));
  const ranges: { start: number; end: number; own: boolean }[] = [];
  let plain = "";
  cursor = 0;
  for (const match of flat.matchAll(/Q9openclawmention9Q(\d+)Q/gu)) {
    const span = selections[Number(match[1])];
    if (!span) {
      return undefined;
    }
    plain += flat.slice(cursor, match.index);
    const start = plain.length;
    plain += truncateUtf16Safe(
      text
        .slice(span.start, span.end)
        .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
        .trim(),
      80,
    );
    ranges.push({ start, end: plain.length, own: span.profileId === profileId });
    cursor = match.index + match[0].length;
  }
  plain += flat.slice(cursor);
  const selected = ranges.find((range) => range.own && range.start < range.end);
  if (!selected) {
    return undefined;
  }
  // Keep short messages whole. For long messages, reserve both lines for the selection and reply context.
  const start = plain.length <= 48 ? 0 : Math.max(0, selected.start - 22);
  const lead = sliceUtf16Safe(plain, start, selected.start);
  const cut = selected.start - lead.length;
  const prefix = from > 0 || cut > 0 ? "…" : "";
  const remainder = plain.slice(cut);
  const clipped = to < text.length || remainder.length + prefix.length > MENTION_EXCERPT_MAX;
  const body = truncateUtf16Safe(remainder, MENTION_EXCERPT_MAX - prefix.length - Number(clipped));
  return {
    excerpt: prefix + body + (clipped ? "…" : ""),
    excerptMentions: ranges
      .filter((r) => r.start >= cut && r.end <= cut + body.length && r.end > r.start)
      .map((r) => ({
        start: r.start - cut + prefix.length,
        end: r.end - cut + prefix.length,
        own: r.own,
      })),
  };
}

export function mentionInboxUnavailable(
  log?: Pick<SubsystemLogger, "warn">,
): Result<never, ErrorShape> {
  log?.warn("The mention Inbox could not read or save its current state. Reconnect to retry.");
  return err(
    errorShape(ErrorCodes.UNAVAILABLE, "The mention Inbox is unavailable. Reconnect to retry.", {
      retryable: true,
    }),
  );
}
