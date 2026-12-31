export type SlackMediaResult = {
  path: string;
  size: number;
  contentType?: string;
  fileName?: string;
  placeholder: string;
  source?: "quote";
  forwardedMedia?: true;
};

export const MAX_SLACK_MEDIA_FILES = 8;

export function markReferencedSlackAudio(
  media: SlackMediaResult,
  origin: "share" | "starter",
): SlackMediaResult {
  if (
    !media.contentType?.trim().toLowerCase().startsWith("audio/") &&
    !/\.(?:ogg|opus|oga)$/iu.test(media.fileName ?? media.path)
  ) {
    return media;
  }
  const { forwardedMedia: _prior, ...recording } = media;
  return origin === "share"
    ? { ...recording, source: "quote", forwardedMedia: true }
    : { ...recording, source: "quote" };
}
