import { t } from "../../../i18n/index.ts";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import type { MessageContentItem } from "../../../lib/chat/chat-types.ts";

registerChatComposerEnglish();

type AttachmentFailureCode = Extract<
  MessageContentItem,
  { type: "attachment_error" }
>["attachment"]["code"];

export function attachmentFailureReason(
  code: AttachmentFailureCode,
  reason?: "epub-invalid",
): string {
  if (reason === "epub-invalid") {
    return t("chat.attachments.failureInvalidEpub");
  }
  return code === "file-not-found"
    ? t("chat.attachments.failureFileNotFound")
    : code === "file-too-large"
      ? t("chat.attachments.failureFileTooLarge")
      : code === "unsupported-format"
        ? t("chat.attachments.failureUnsupportedFormat")
        : code === "invalid-reference"
          ? t("chat.attachments.failureInvalidReference")
          : t("chat.attachments.failureDeliveryFailed");
}
