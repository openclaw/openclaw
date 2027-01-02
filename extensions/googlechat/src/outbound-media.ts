import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { resolveChannelMediaLimit } from "openclaw/plugin-sdk/media-store";
import { loadOutboundMediaFromUrl } from "openclaw/plugin-sdk/outbound-media";
import { isTransientNetworkError } from "openclaw/plugin-sdk/retry-runtime";
import { GoogleChatApiError, uploadGoogleChatAttachment } from "./api.js";

const GOOGLE_CHAT_MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024;

type UploadParams = Parameters<typeof uploadGoogleChatAttachment>[0];
type MediaAccess = Pick<
  NonNullable<Parameters<typeof loadOutboundMediaFromUrl>[1]>,
  "mediaAccess" | "mediaLocalRoots" | "mediaReadFile"
>;

export async function uploadGoogleChatOutboundMedia(
  params: Pick<UploadParams, "account" | "space" | "assertDirectAdapterHandoff"> & {
    cfg: OpenClawConfig;
  } & MediaAccess & { source: string; fileName?: string },
) {
  const { account, space, assertDirectAdapterHandoff, cfg } = params;
  assertDirectAdapterHandoff?.();
  let media: Awaited<ReturnType<typeof loadOutboundMediaFromUrl>>;
  try {
    media = await loadOutboundMediaFromUrl(params.source, {
      mediaAccess: params.mediaAccess,
      mediaLocalRoots: params.mediaLocalRoots,
      mediaReadFile: params.mediaReadFile,
      maxBytes: Math.min(
        GOOGLE_CHAT_MAX_ATTACHMENT_BYTES,
        resolveChannelMediaLimit({
          cfg,
          channel: "googlechat",
          accountId: account.accountId,
        }).maxBytes,
      ),
      optimizeImages: false,
    });
  } catch (cause) {
    throw new PlatformMessageNotDispatchedError(
      cause instanceof Error ? cause.message : String(cause),
      { cause, retryable: false },
    );
  }
  try {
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
        ? `${cause.message} Google Chat bot uploads require a private Chat app and a conversation in its Workspace organization that does not allow external users.`
        : cause instanceof Error
          ? cause.message
          : String(cause);
    throw new PlatformMessageNotDispatchedError(message, {
      cause,
      retryable:
        (cause instanceof GoogleChatApiError && (cause.status === 429 || cause.status >= 500)) ||
        isTransientNetworkError(cause),
    });
  }
}
