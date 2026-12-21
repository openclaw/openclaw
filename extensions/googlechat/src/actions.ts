import {
  jsonResult,
  readStringArrayParam,
  readStringParam,
} from "openclaw/plugin-sdk/channel-actions";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveGoogleChatAccount } from "./accounts.js";
import { sendGoogleChatMessage } from "./api.js";
import { formatGoogleChatMediaText } from "./format.js";
import { googleChatSendResult } from "./send-result.js";
import { resolveGoogleChatOutboundSpace } from "./targets.js";
import { readGoogleChatThreadId, resolveGoogleChatThread } from "./thread-target.js";

const OUTBOUND_MEDIA_KEYS = ["media", "mediaUrl", "path", "filePath", "fileUrl"] as const;
const STRUCTURED_ATTACHMENT_MEDIA_KEYS = [...OUTBOUND_MEDIA_KEYS, "url"] as const;

function readGoogleChatMediaUrls(params: Record<string, unknown>): string[] {
  return [
    ...OUTBOUND_MEDIA_KEYS.map((key) => readStringParam(params, key)),
    ...(readStringArrayParam(params, "mediaUrls") ?? []),
    ...(Array.isArray(params.attachments) ? params.attachments : []).flatMap((attachment) =>
      isRecord(attachment)
        ? STRUCTURED_ATTACHMENT_MEDIA_KEYS.map((key) => readStringParam(attachment, key))
        : [],
    ),
  ].filter((value): value is string => value !== undefined);
}

export async function handleGoogleChatAction({
  action,
  params,
  cfg,
  accountId,
  assertDirectAdapterHandoff,
  onPlatformSendDispatch,
}: ChannelMessageActionContext) {
  if (action === "upload-file") {
    throw new Error(
      "Google Chat outbound attachments require user OAuth and are not supported by this service-account channel.",
    );
  }

  const mediaUrls = action === "send" ? readGoogleChatMediaUrls(params) : [];
  const content =
    action === "send"
      ? formatGoogleChatMediaText(
          readStringParam(params, "message", {
            required: mediaUrls.length === 0,
            allowEmpty: true,
          }),
          mediaUrls,
        )
      : "";

  const account = resolveGoogleChatAccount({
    cfg,
    accountId,
  });
  if (!account.enabled) {
    throw new Error("Enable the selected Google Chat account before sending.");
  }
  if (account.credentialSource === "none" || account.tokenStatus === "configured_unavailable") {
    throw new Error("Google Chat credentials are missing.");
  }

  if (action === "send") {
    const to = readStringParam(params, "to", { required: true });
    const threadId = readGoogleChatThreadId(params.threadId ?? params.thread_id);
    const space = await resolveGoogleChatOutboundSpace({
      account,
      target: to,
      assertDirectAdapterHandoff,
    });

    const sent = await sendGoogleChatMessage({
      account,
      space,
      text: content,
      thread: resolveGoogleChatThread(space, threadId, readStringParam(params, "replyTo")),
      allowThreadFallback: threadId === undefined,
      assertDirectAdapterHandoff,
      onPlatformSendDispatch,
    });
    if (!sent) {
      return jsonResult({ status: "suppressed", reason: "approval_followup" });
    }
    return jsonResult({ ok: true, to: space, ...sent, ...googleChatSendResult(space, sent) });
  }

  throw new Error(`Action ${action} is not supported for provider googlechat.`);
}
