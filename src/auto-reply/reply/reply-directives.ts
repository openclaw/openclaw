import { trySafeFileURLToPath } from "@openclaw/fs-safe/advanced";
import type { RelativeMediaCaption, RelativeMediaCaptionGroup } from "../../media/parse-output.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import {
  parseInlineDirectives,
  stripInlineDirectiveTagsForDelivery,
} from "../../utils/directive-tags.js";
import {
  appendReplyMediaFailures,
  type ReplyMediaFailure,
  type ReplyPayloadMetadata,
} from "../reply-payload.js";
import { sanitizePendingFinalDeliveryText } from "./pending-final-delivery-state.js";

export type ReplyDirectiveParseResult = {
  text: string;
  mediaUrls?: string[];
  relativeMediaSplits?: ReplyPayloadMetadata["relativeMediaSplits"];
  mediaFailures?: ReplyMediaFailure[];
  replyToId?: string;
  replyToCurrent?: boolean;
  replyToTag: boolean;
  audioAsVoice?: boolean;
};

export function parseReplyDirectives(
  raw: string,
  options: {
    currentMessageId?: string;
    knownMedia?: { mediaUrls?: readonly string[]; mediaUrl?: string };
    expandedLists?: ReadonlySet<string>;
    preserveRelativeMediaBoundaries?: boolean;
    extractMarkdownImages?: boolean;
    preserveTrailingWhitespace?: boolean;
    onAudioDirective?: () => void;
  } = {},
): ReplyDirectiveParseResult {
  const known = options.knownMedia;
  const split = splitMediaFromOutput(raw, {
    relativeMedia: options.preserveRelativeMediaBoundaries ? "preserve-list" : "prepare",
    expandedLists: options.expandedLists,
    knownMediaUrls:
      known?.mediaUrls?.length || known?.mediaUrl
        ? new Set([...(known.mediaUrls ?? []), ...(known.mediaUrl ? [known.mediaUrl] : [])])
        : undefined,
    extractMarkdownImages: options.extractMarkdownImages,
    preserveTrailingWhitespace: options.preserveTrailingWhitespace,
    onAudioDirective: options.onAudioDirective,
  });
  let text = split.text ?? "";

  const replyParsed = text.includes("[[")
    ? parseInlineDirectives(text, {
        currentMessageId: options.currentMessageId,
        stripAudioTag: false,
        preserveTrailingWhitespace: options.preserveTrailingWhitespace,
      })
    : undefined;

  text = stripInlineDirectiveTagsForDelivery(replyParsed?.hasReplyTag ? replyParsed.text : text, {
    preserveTrailingWhitespace: options.preserveTrailingWhitespace,
  }).text;

  const mediaFailures = Array.from(
    { length: split.rejectedMediaCount ?? 0 },
    (): ReplyMediaFailure => ({
      code: "invalid-reference",
      kind: "document",
      label: "Media not attached",
    }),
  );

  text = appendReplyMediaFailures(text, mediaFailures) ?? "";
  for (const group of split.relativeMediaSplits?.values() ?? []) {
    if (group.listCaption && "source" in group.listCaption) {
      group.listCaption = {
        source: raw,
        expandedLists: group.listCaption.expandedLists,
        text,
        extractMarkdownImages: options.extractMarkdownImages,
        preserveTrailingWhitespace: options.preserveTrailingWhitespace,
      };
    }
  }

  return {
    text,
    mediaUrls: split.mediaUrls?.map((source) => trySafeFileURLToPath(source) ?? source),
    ...(split.relativeMediaSplits ? { relativeMediaSplits: split.relativeMediaSplits } : {}),
    ...(mediaFailures.length ? { mediaFailures } : {}),
    replyToId: replyParsed?.replyToId,
    replyToCurrent: replyParsed?.replyToCurrent || undefined,
    replyToTag: replyParsed?.hasReplyTag ?? false,
    audioAsVoice: split.audioAsVoice,
  };
}

export function resolveRelativeMediaCaption(
  caption: RelativeMediaCaption | RelativeMediaCaptionGroup,
  stagedLists?: ReadonlySet<string>,
) {
  const selectedLists =
    "payloads" in caption && caption.expandedLists?.size
      ? new Set([...caption.expandedLists, ...(stagedLists ?? [])])
      : stagedLists;
  const resolve = (part: string | RelativeMediaCaption) => {
    if (typeof part === "string") {
      return part;
    }
    if (!selectedLists?.size) {
      return part.text;
    }
    const expandedLists = part.expandedLists?.size
      ? new Set([...part.expandedLists, ...selectedLists])
      : selectedLists;
    if (part.raw) {
      return splitMediaFromOutput(part.source, { relativeMedia: "prepare", expandedLists }).text;
    }
    return parseReplyDirectives(part.source, {
      extractMarkdownImages: part.extractMarkdownImages,
      preserveTrailingWhitespace: part.preserveTrailingWhitespace,
      expandedLists,
    }).text;
  };
  return "payloads" in caption
    ? caption.payloads
        .map((part) => sanitizePendingFinalDeliveryText(resolve(part)))
        .filter(Boolean)
        .join("\n\n")
    : resolve(caption);
}
