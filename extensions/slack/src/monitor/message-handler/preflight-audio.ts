import fs from "node:fs/promises";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { mimeTypeFromFilePath } from "openclaw/plugin-sdk/media-mime";
import {
  createChannelPreflightAudio,
  formatAudioTranscriptForAgent,
} from "openclaw/plugin-sdk/media-understanding-runtime";
import type { MsgContext } from "openclaw/plugin-sdk/reply-runtime";
import type { SlackFile, SlackMessageEvent } from "../../types.js";
import type { SlackChatType } from "../channel-type.js";
import { MAX_SLACK_MEDIA_FILES, type SlackMediaResult } from "../media-types.js";

function isSlackAudioFile(file: SlackFile): boolean {
  if (file.subtype === "slack_audio") {
    return true;
  }
  const mime = file.mimetype?.split(";")[0]?.trim().toLowerCase();
  if (mime?.startsWith("audio/")) {
    return true;
  }
  return Boolean(mimeTypeFromFilePath(file.name)?.startsWith("audio/"));
}

const slackPreflightAudio = createChannelPreflightAudio({
  channel: "slack",
  isAudio: isSlackAudioFile,
});

export function findSlackPreflightAudioFile(
  message: SlackMessageEvent,
  options: { allowCaptioned?: boolean } = {},
): SlackFile | undefined {
  if (!options.allowCaptioned && message.text?.trim()) {
    return undefined;
  }
  return message.files?.slice(0, MAX_SLACK_MEDIA_FILES).find(isSlackAudioFile);
}

export function formatSlackAudioTranscriptForAgent(params: {
  transcript: string;
  rawBody: string;
}): string {
  const framed = formatAudioTranscriptForAgent(params.transcript);
  return [framed, params.rawBody].filter(Boolean).join("\n");
}

export async function resolveSlackPreflightAudioTranscript(params: {
  media: readonly SlackMediaResult[];
  rawBody: string;
  cfg: OpenClawConfig;
  chatType: SlackChatType;
  accountId: string;
  originatingTo: string;
  sessionKey: string;
  messageThreadId?: string;
}): Promise<{
  transcript: string;
  mediaIndex: number;
  MediaUnderstandingTranscriptText?: string;
} | null> {
  const mediaIndex = params.media.findIndex((entry) =>
    entry.contentType?.toLowerCase().startsWith("audio/"),
  );
  if (mediaIndex < 0) {
    return null;
  }
  const ctx: MsgContext = {
    RawBody: params.rawBody,
    media: [...params.media],
    Provider: "slack",
    Surface: "slack",
    OriginatingChannel: "slack",
    OriginatingTo: params.originatingTo,
    AccountId: params.accountId,
    MessageThreadId: params.messageThreadId,
    ChatType: params.chatType,
    SessionKey: params.sessionKey,
  };
  const transcript = await slackPreflightAudio.resolve({
    request: { ctx, cfg: params.cfg },
  });
  return transcript
    ? {
        transcript,
        mediaIndex,
        MediaUnderstandingTranscriptText: ctx.MediaUnderstandingTranscriptText,
      }
    : null;
}

export const sendSlackPreflightAudioTranscriptEcho =
  slackPreflightAudio.send.bind(slackPreflightAudio);

export async function discardSlackPreflightMedia(
  media: readonly SlackMediaResult[] | null | undefined,
): Promise<void> {
  await Promise.allSettled((media ?? []).map((entry) => fs.rm(entry.path, { force: true })));
}
