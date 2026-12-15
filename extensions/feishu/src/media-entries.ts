import { collectReplyMediaEntries } from "openclaw/plugin-sdk/channel-outbound";
import type { ReplyPayload } from "../runtime-api.js";

export function collectNormalizedFeishuMediaEntries(
  payload: Pick<ReplyPayload, "attachments">,
  mediaUrls: readonly string[],
) {
  const attachments = payload.attachments ?? [];
  const isReferenced = (attachment: (typeof attachments)[number]) =>
    Boolean(
      (attachment.path ?? attachment.url ?? attachment.mediaUrl ?? attachment.filePath)?.trim(),
    );
  const positional = collectReplyMediaEntries({
    mediaUrls: [...mediaUrls],
    attachments: attachments.filter((attachment) => !isReferenced(attachment)),
  });
  const referenced = collectReplyMediaEntries(
    {
      mediaUrls: [...mediaUrls],
      attachments: attachments.filter(isReferenced),
    },
    mediaUrls,
  );
  return mediaUrls.map((url, index) => ({
    url,
    attachment: referenced[index]?.attachment ?? positional[index]?.attachment,
  }));
}
