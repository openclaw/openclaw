import "./chat-attribution.css";
import { resolveLocalUserName } from "../../../app/user-identity.ts";
import type { MessageGroup, NormalizedMessage } from "../../../lib/chat/chat-types.ts";
import { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import { formatSenderLabel, type SenderIdentity } from "../../../lib/chat/sender-label.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import type { ReplyPreview, ReplyPreviewLookup } from "./chat-reply-preview.types.ts";

export type ReplyLine = {
  state: "hidden" | "reserved" | "named" | "unavailable";
  name?: string;
  text?: string;
  sender?: SenderIdentity;
  agentAvatar?: ReplyPreview["agentAvatar"];
  openId?: string;
};

export const NO_REPLY_LINE: ReplyLine = { state: "hidden" };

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
  const reserves = !context || shared || source;
  const known = (reserves && snapshotName) || "";
  if (result && ("missing" in result || (reserves && !known && "oversized" in result))) {
    return reserves ? { state: "unavailable", name: known } : NO_REPLY_LINE;
  }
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
  const ownPrompt =
    context &&
    !shared &&
    ((source && persistedMessageEntryId(source.message) === id) ||
      (context.runId && preview?.turnRunId === context.runId) ||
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
    const source = group.replyCurrentSource;
    const sender = source && normalizeMessage(source.message).sender;
    return source &&
      (sender || !group.replyShared) &&
      (group.replyShared || source.key !== group.replyTurnSource?.key)
      ? resolveSource(source.message, sender, lookup, group.replyPreviousMessageId)
      : NO_REPLY_LINE;
  }
  return group.replyToSender
    ? resolveSource(
        group.replyToMessage?.message,
        group.replyToSender,
        lookup,
        group.replyPreviousMessageId,
      )
    : NO_REPLY_LINE;
}
