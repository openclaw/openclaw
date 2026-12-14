export type SlackMediaResult = {
  path: string;
  messageId?: string;
  size: number;
  contentType?: string;
  fileName?: string;
  placeholder: string;
};

export const MAX_SLACK_MEDIA_FILES = 8;
