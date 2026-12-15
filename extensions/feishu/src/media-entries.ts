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
