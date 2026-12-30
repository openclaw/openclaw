import { collectReplyMediaEntries } from "openclaw/plugin-sdk/channel-outbound";
import type { ReplyPayload } from "../runtime-api.js";

export function collectNormalizedFeishuMediaEntries(
  payload: Pick<ReplyPayload, "attachments">,
  mediaUrls: readonly string[],
) {
  return collectReplyMediaEntries({
    mediaUrls: [...mediaUrls],
    attachments: payload.attachments,
  });
}

export function resolveFeishuMediaRoutingFileName(
  attachment: NonNullable<ReplyPayload["attachments"]>[number] | undefined,
  explicitRoutingFileName?: string,
): string | undefined {
  const explicit = explicitRoutingFileName?.trim();
  if (explicit) {
    return explicit;
  }
  return attachment?.nameFromExplicitFilename === true
    ? attachment.name?.trim() || undefined
    : undefined;
}
