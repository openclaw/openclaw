import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { loadOutboundMediaFromUrl } from "openclaw/plugin-sdk/outbound-media";
import { GoogleChatApiError, uploadGoogleChatAttachment } from "./api.js";

const GOOGLE_CHAT_MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;

type UploadParams = Parameters<typeof uploadGoogleChatAttachment>[0];
type MediaAccess = Pick<
  NonNullable<Parameters<typeof loadOutboundMediaFromUrl>[1]>,
  "mediaAccess" | "mediaLocalRoots" | "mediaReadFile"
>;

export async function uploadGoogleChatOutboundMedia(
  params: Pick<UploadParams, "account" | "space" | "assertDirectAdapterHandoff"> &
    MediaAccess & { source: string; fileName?: string },
) {
  const { account, space, assertDirectAdapterHandoff } = params;
  try {
    assertDirectAdapterHandoff?.();
    const media = await loadOutboundMediaFromUrl(params.source, {
      mediaAccess: params.mediaAccess,
      mediaLocalRoots: params.mediaLocalRoots,
      mediaReadFile: params.mediaReadFile,
      maxBytes: GOOGLE_CHAT_MAX_ATTACHMENT_BYTES,
      optimizeImages: false,
    });
    return await uploadGoogleChatAttachment({
      account,
      space,
      assertDirectAdapterHandoff,
      buffer: media.buffer,
      contentType: media.contentType,
      fileName: params.fileName ?? media.fileName ?? "attachment",
    });
  } catch (cause) {
    const message =
      cause instanceof GoogleChatApiError && cause.status === 403
        ? "Google Chat denied the attachment upload. Bot uploads require a private Chat app and a conversation in its Workspace organization that does not allow external users."
        : cause instanceof Error
          ? cause.message
          : String(cause);
    throw new PlatformMessageNotDispatchedError(message, {
      cause,
      retryable:
        cause instanceof GoogleChatApiError && (cause.status === 429 || cause.status >= 500),
    });
  }
}
