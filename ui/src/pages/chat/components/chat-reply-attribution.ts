import "./chat-attribution.css";
import { resolveLocalUserName } from "../../../app/user-identity.ts";
import type { MessageGroup, NormalizedMessage } from "../../../lib/chat/chat-types.ts";
import { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import { formatSenderLabel, type SenderIdentity } from "../../../lib/chat/sender-label.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import { isDirectAnswer } from "../chat-turn-boundary.ts";
import { isOwnSenderGroup, ownChannelProfile, type ChatViewer } from "./chat-message-sender.ts";
import type { ReplyPreview, ReplyPreviewLookup } from "./chat-reply-preview.types.ts";

export type ReplyLine = (
  | { state: "hidden" | "reserved" | "named" | "unavailable"; externalReply?: never }
  | { state: "external"; externalReply: NonNullable<NormalizedMessage["externalReply"]> }
) & {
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
  return name
    ? {
        state: "named",
        name,
        text: id && id === previousMessageId ? undefined : preview?.text,
        sender: { ...author, name },
        agentAvatar: preview?.agentAvatar,
        openId: id,
      }
    : NO_REPLY_LINE;
}

function resolveTarget(
  id: string,
  snapshot: NormalizedMessage["replyPreview"],
  lookup: ReplyPreviewLookup | undefined,
  context?: ReplyContext,
): ReplyLine {
  const result = lookup?.(id);
  const preview = foundPreview(result);
  const oversized = Boolean(result && "oversized" in result);
  const reserves = !context || Boolean(context.replyShared || context.replyTurnSource);
  const known = (reserves && snapshot?.senderLabel) || "";
  if ((result && "missing" in result) || (reserves && !known && oversized)) {
    return reserves ? { state: "unavailable", name: known } : NO_REPLY_LINE;
  }
  const sender = preview?.sender;
  const label = preview?.senderLabel || formatSenderLabel(sender) || "";
  const idOnly =
    Boolean(sender) &&
    !sender?.name?.trim() &&
    !sender?.username?.trim() &&
    (label === formatSenderLabel(sender) || label === resolveLocalUserName());
  const name =
    (!preview
      ? known
      : !context?.replyShared
        ? label
        : !sender
          ? known
          : idOnly
            ? known || formatSenderLabel(sender)
            : label) || "";
  const ownPrompt =
    context &&
    !context.replyShared &&
    ((context.replyTurnSource && persistedMessageEntryId(context.replyTurnSource.message) === id) ||
      (context.runId && preview?.turnRunId === context.runId) ||
      (!context.replyTurnSource && preview && !preview.sender && !preview.turnRunId));
  if (name && !ownPrompt) {
    return {
      state: "named",
      name,
      text: id === context?.replyPreviousMessageId ? undefined : preview?.text,
      sender: { ...sender, name },
      agentAvatar: preview?.agentAvatar,
      openId: id,
    };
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
  viewer: ChatViewer,
  shared: boolean | undefined,
): ReplyLine {
  if (message.externalReply) {
    return { state: "external", externalReply: message.externalReply };
  }
  const target = message.replyTarget;
  if (target?.kind !== "id") {
    return NO_REPLY_LINE;
  }
  const line = resolveTarget(
    target.id,
    message.replyPreview,
    lookup,
    shared ? { replyShared: true } : undefined,
  );
  const author = ownChannelProfile(line.sender, viewer);
  if (author) {
    return { ...line, sender: author, name: author.name };
  }
  const identity = line.sender?.identity;
  if (identity?.type === "profile" && identity.id === viewer.userId) {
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
  viewer?: ChatViewer,
): ReplyLine {
  if (group.role !== "assistant") {
    return NO_REPLY_LINE;
  }
  const targets = group.messages.map(({ message }) => normalizeMessage(message).replyTarget);
  const explicit = targets.find((target) => target?.kind === "id");
  if (explicit?.kind === "id") {
    const previews = replyMessages
      .map(({ message }) => normalizeMessage(message))
      .filter(({ replyTarget }) => replyTarget?.kind === "id" && replyTarget.id === explicit.id)
      .map(({ replyPreview }) => replyPreview);
    const snapshot =
      previews.find((preview) => preview?.text && preview.senderLabel) ??
      previews.find((preview) => preview?.senderLabel) ??
      previews.find(Boolean);
    return resolveTarget(explicit.id, snapshot, lookup, group);
  }
  if (targets.some((target) => target?.kind === "current")) {
    const source = group.replyCurrentSource;
    const sender = source && normalizeMessage(source.message).sender;
    if (
      source &&
      viewer &&
      sender?.identity?.type === "observation" &&
      isOwnSenderGroup({ sender }, viewer) &&
      isDirectAnswer({ ...group, replyToMessage: source })
    ) {
      return NO_REPLY_LINE;
    }
    return source &&
      (sender || !group.replyShared) &&
      (group.replyShared || source.key !== group.replyTurnSource?.key)
      ? resolveSource(source.message, sender, lookup, group.replyPreviousMessageId)
      : NO_REPLY_LINE;
  }
  if (isDirectAnswer(group)) {
    return NO_REPLY_LINE;
  }
  return group.replyToSender || group.replyToMessage
    ? resolveSource(
        group.replyToMessage?.message,
        group.replyToSender,
        lookup,
        group.replyPreviousMessageId,
      )
    : NO_REPLY_LINE;
}
