import { trySafeFileURLToPath } from "@openclaw/fs-safe/advanced";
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
    preserveRelativeMediaBoundaries?: boolean;
    extractMarkdownImages?: boolean;
    preserveTrailingWhitespace?: boolean;
    onAudioDirective?: () => void;
  } = {},
): ReplyDirectiveParseResult {
  const known = options.knownMedia;
  const split = splitMediaFromOutput(raw, {
    relativeMedia: options.preserveRelativeMediaBoundaries ? "preserve-list" : "prepare",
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
  for (const [source, group] of split.relativeMediaSplits ?? []) {
    if (source.split(/\s+/).length > group.parts.length) {
      group.listCaption = {
        source: raw,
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
