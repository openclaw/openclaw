import {
  jsonResult,
  readStringArrayParam,
  readStringParam,
} from "openclaw/plugin-sdk/channel-actions";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveGoogleChatAccount } from "./accounts.js";
import { sendGoogleChatMessage } from "./api.js";
import { formatGoogleChatMediaText, splitGoogleChatMediaUrls } from "./format.js";
import { uploadGoogleChatOutboundMedia } from "./outbound-media.js";
import { resolveGoogleChatOutboundSpace } from "./targets.js";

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
  mediaAccess,
  mediaLocalRoots,
  mediaReadFile,
  assertDirectAdapterHandoff,
  onPlatformSendDispatch,
}: ChannelMessageActionContext) {
  if (action !== "send") {
    throw new Error(`Action ${action} is not supported for provider googlechat.`);
  }

  const sources = readGoogleChatMediaUrls(params);
  const { links, files } = splitGoogleChatMediaUrls(sources);
  const fileName = readStringParam(params, "filename");
  const text = formatGoogleChatMediaText(
    readStringParam(params, "message", { required: sources.length === 0, allowEmpty: true }),
    links,
  );
  const account = resolveGoogleChatAccount({ cfg, accountId });
  if (account.credentialSource === "none" || account.tokenStatus === "configured_unavailable") {
    throw new Error("Google Chat credentials are missing.");
  }

  const to = readStringParam(params, "to", { required: true });
  const thread = readStringParam(params, "threadId") ?? readStringParam(params, "replyTo");
  const space = await resolveGoogleChatOutboundSpace({
    account,
    target: to,
    assertDirectAdapterHandoff,
  });
  const upload = {
    cfg,
    account,
    space,
    assertDirectAdapterHandoff,
    mediaAccess,
    mediaLocalRoots,
    mediaReadFile,
  };
  const attachments = [];
  for (const source of files) {
    attachments.push(await uploadGoogleChatOutboundMedia({ ...upload, source, fileName }));
  }
  const sent = await sendGoogleChatMessage({
    account,
    space,
    text,
    thread,
    ...(attachments.length ? { attachments } : {}),
    assertDirectAdapterHandoff,
    onPlatformSendDispatch,
  });
  return jsonResult({ ok: true, to: space, ...sent });
}
