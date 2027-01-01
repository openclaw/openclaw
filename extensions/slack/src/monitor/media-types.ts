import type { SlackAttachment, SlackFile } from "../types.js";

export type SlackMediaResult = {
  path: string;
  size: number;
  contentType?: string;
  fileName?: string;
  placeholder: string;
};

export type SlackMediaPreparation = Map<
  SlackFile | SlackAttachment | string,
  { media: SlackMediaResult | null; reason?: string }
>;

export const MAX_SLACK_MEDIA_FILES = 8;
