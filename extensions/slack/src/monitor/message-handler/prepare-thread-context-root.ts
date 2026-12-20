import type { SlackAttachment, SlackFile } from "../../types.js";
import { isSlackUnfurlAttachment } from "../block-text.js";

export function isSlackThreadAuthorCurrentBot(params: {
  identity: { botUserId?: string; botId?: string };
  author: { userId?: string; botId?: string };
}): boolean {
  const { identity, author } = params;
  if (identity.botUserId && author.userId && author.userId === identity.botUserId) {
    return true;
  }
  if (identity.botId && author.botId && author.botId === identity.botId) {
    return true;
  }
  return false;
}

export function hasSlackThreadHistoryMedia(
  message: { files?: readonly SlackFile[]; attachments?: readonly SlackAttachment[] },
  currentBotRoot: boolean,
): boolean {
  return Boolean(
    message.files?.length ||
    message.attachments?.some(
      (attachment) =>
        !currentBotRoot ||
        attachment.files?.length ||
        attachment.is_share === true ||
        (!isSlackUnfurlAttachment(attachment) && !attachment.from_url?.trim()),
    ),
  );
}
