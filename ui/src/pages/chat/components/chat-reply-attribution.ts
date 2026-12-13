import "./chat-attribution.css";
import { resolveLocalUserName } from "../../../app/user-identity.ts";
import type { MessageGroup, NormalizedMessage } from "../../../lib/chat/chat-types.ts";
import { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import { formatSenderLabel, type SenderIdentity } from "../../../lib/chat/sender-label.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import type { ReplyPreview, ReplyPreviewLookup } from "./chat-reply-preview.types.ts";

/**
 * One "Replying to" line. `hidden` renders nothing, `reserved` keeps an
 * invisible row while the lookup that can fill it runs, `named` shows the
 * author, and `unavailable` is the placeholder for a missing original (after
 * the snapshot's sender name, when it has one).
 */
export type ReplyLine = {
  state: "hidden" | "reserved" | "named" | "unavailable";
  name?: string;
  text?: string;
  sender?: SenderIdentity;
  agentAvatar?: ReplyPreview["agentAvatar"];
  /** The original the name navigates to, loaded or not. */
  openId?: string;
};

export const NO_REPLY_LINE: ReplyLine = { state: "hidden" };

/** Splits a display name after its first word; names without spaces stay whole. */
export function splitReplyName(name: string): { first: string; rest: string } {
  const match = /^(\S+)(\s.*)$/su.exec(name);
  return match ? { first: match[1]!, rest: match[2]! } : { first: name, rest: "" };
}

type ReplyContext = Pick<
  MessageGroup,
  "replyShared" | "replyTurnSource" | "replyPreviousMessageId" | "runId"
>;

function foundPreview(result: ReturnType<ReplyPreviewLookup>) {
  return result && !("pending" in result || "missing" in result || "oversized" in result)
    ? result
    : undefined;
}

function namedReply(
  name: string,
  id: string | undefined,
  sender: ReplyPreview["sender"],
  preview: ReplyPreview | undefined,
  previous?: string,
): ReplyLine {
  return {
    state: "named",
    name,
    openId: id,
    text: id === previous ? undefined : preview?.text,
    sender: { ...sender, name },
    agentAvatar: preview?.agentAvatar,
  };
}

/** A known original: a transcript row the thread already names (automatic or resolved current). */
function resolveSource(
  source: unknown,
  sender: SenderIdentity | undefined,
  lookup: ReplyPreviewLookup | undefined,
  previousMessageId?: string,
): ReplyLine {
  const id = source ? (persistedMessageEntryId(source) ?? undefined) : undefined;
  const preview = id ? foundPreview(lookup?.(id)) : undefined;
  const author = sender ?? preview?.sender;
  const name = preview?.senderLabel || formatSenderLabel(author);
  return name ? namedReply(name, id, author, preview, previousMessageId) : NO_REPLY_LINE;
}

/** An explicit `replyToId`: never guesses its author; a lookup settles it in place. */
function resolveTarget(
  id: string,
  snapshotName: string | null | undefined,
  lookup: ReplyPreviewLookup | undefined,
  context?: ReplyContext,
): ReplyLine {
  const result = lookup?.(id);
  const preview = foundPreview(result);
  const shared = context?.replyShared;
  const source = context?.replyTurnSource;
  // Reserve the row only when the answer can fill it: a 1:1 turn whose prompt
  // is not loaded may be answering that prompt, which stays hidden. Only the
  // fetched original's run ownership can settle that, never a snapshot.
  const reserves = !context || shared || source;
  const known = (reserves && snapshotName) || "";
  // A missing original, or an oversized one nothing names, keeps its reserved
  // row as a placeholder: known snapshot facts only, no avatar or link.
  if (result && ("missing" in result || (reserves && !known && "oversized" in result))) {
    return reserves ? { state: "unavailable", name: known } : NO_REPLY_LINE;
  }
  // A source without sender provenance keeps its neutral label in a 1:1 thread;
  // shared, only its snapshot can name it. A shared sender with an id but no
  // name keeps the snapshot's name before its raw id, never the viewer fallback.
  const sender = preview?.sender;
  const senderLabel = formatSenderLabel(sender);
  const label = preview?.senderLabel || senderLabel || "";
  const idOnly =
    Boolean(sender) &&
    !sender?.name?.trim() &&
    !sender?.username?.trim() &&
    (label === senderLabel || label === resolveLocalUserName());
  const name =
    !preview || (shared && !sender) ? known : shared && idOnly ? known || senderLabel : label;
  // A 1:1 turn answering its own prompt adds nothing, even with the prompt paged out.
  const ownPrompt =
    context &&
    !shared &&
    ((source && persistedMessageEntryId(source.message) === id) ||
      (context.runId && preview?.turnRunId === context.runId) ||
      // Without the turn's prompt, an original with no author or run may be that prompt.
      (!source && preview && !sender && !preview.turnRunId));
  if (name && !ownPrompt) {
    return namedReply(name, id, sender, preview, context?.replyPreviousMessageId);
  }
  if (preview || name) {
    return NO_REPLY_LINE;
  }
  return {
    state: result && "pending" in result && reserves ? "reserved" : "hidden",
  };
}

/** A message's own target: a participant's reply, or your own inside its bubble. */
export function resolveMessageReplyLine(
  message: NormalizedMessage,
  lookup: ReplyPreviewLookup | undefined,
  userId: string | null | undefined,
  shared: boolean | undefined,
): ReplyLine {
  const target = message.replyTarget;
  const snapshot = message.replyPreview;
  const own = message.role === "user" ? snapshot : undefined;
  if (target?.kind !== "id") {
    return !target && own?.text
      ? { state: "named", name: own.senderLabel ?? undefined, text: own.text }
      : NO_REPLY_LINE;
  }
  const line = resolveTarget(
    target.id,
    snapshot?.senderLabel,
    lookup,
    shared ? { replyShared: true } : undefined,
  );
  if (own?.isQuote && line.state === "named") {
    line.text = own.text;
  }
  const identity = line.sender?.identity;
  if (identity?.type === "profile" && identity.id === userId) {
    line.name = resolveLocalUserName();
  }
  return line;
}

/**
 * An assistant group's line. Only the group's own messages carry the target (a
 * frame passes its final answer's group); `replyMessages` lends their snapshots.
 */
export function resolveGroupReplyLine(
  group: ReplyContext &
    Pick<
      MessageGroup,
      "role" | "messages" | "replyCurrentSource" | "replyToSender" | "replyToMessage"
    >,
  lookup?: ReplyPreviewLookup,
  replyMessages: MessageGroup["messages"] = group.messages,
): ReplyLine {
  if (group.role !== "assistant") {
    return NO_REPLY_LINE;
  }
  const targets = group.messages.map(({ message }) => normalizeMessage(message).replyTarget);
  const explicit = targets.find((target) => target?.kind === "id");
  if (explicit) {
    let name: string | undefined;
    for (const { message } of replyMessages) {
      const { replyTarget, replyPreview } = normalizeMessage(message);
      if (
        replyTarget?.kind !== "id" ||
        replyTarget.id !== explicit.id ||
        !replyPreview?.senderLabel
      ) {
        continue;
      }
      name ??= replyPreview.senderLabel;
      if (replyPreview.text) {
        name = replyPreview.senderLabel;
        break;
      }
    }
    return resolveTarget(explicit.id, name, lookup, group);
  }
  if (targets.some((target) => target?.kind === "current")) {
    // reply_to_current resolves only through the prompt that started this run,
    // never the latest prompt; in 1:1 its own turn's prompt adds nothing.
    const source = group.replyCurrentSource;
    const sender = source && normalizeMessage(source.message).sender;
    return source &&
      (sender || !group.replyShared) &&
      (group.replyShared || source.key !== group.replyTurnSource?.key)
      ? resolveSource(source.message, sender, lookup, group.replyPreviousMessageId)
      : NO_REPLY_LINE;
  }
  // Automatic attribution: several people share this thread.
  return group.replyToSender
    ? resolveSource(
        group.replyToMessage?.message,
        group.replyToSender,
        lookup,
        group.replyPreviousMessageId,
      )
    : NO_REPLY_LINE;
}
