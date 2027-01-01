import type { ChannelMessageSendMediaContext } from "openclaw/plugin-sdk/channel-outbound";
import { sendHostedFileUrl } from "./client.js";
import {
  SynologyAttachmentError,
  SynologyAttachmentUnconfirmedError,
} from "./hosted-media-route.js";
import { prepareSynologyHostedMedia } from "./outbound-media.js";
import type { ResolvedSynologyChatAccount } from "./types.js";

export async function sendSynologyAttachment(
  params: {
    account: ResolvedSynologyChatAccount;
    to: string;
    mediaUrl: string;
    caption?: string;
    signal?: AbortSignal;
  } & Pick<
    ChannelMessageSendMediaContext,
    "mediaAccess" | "mediaLocalRoots" | "mediaReadFile" | "onPlatformSendDispatch"
  >,
): Promise<{ messageId?: string }> {
  const { account } = params;
  const prepared = await prepareSynologyHostedMedia({
    account,
    mediaUrl: params.mediaUrl,
    mediaAccess: params.mediaAccess,
    mediaLocalRoots: params.mediaLocalRoots,
    mediaReadFile: params.mediaReadFile,
    signal: params.signal,
  });
  const sendResult = await sendHostedFileUrl(
    account.incomingUrl,
    prepared.url,
    params.to,
    account.allowInsecureSsl,
    async () => {
      await params.onPlatformSendDispatch?.();
      params.signal?.throwIfAborted();
    },
    params.caption,
  ).catch(async (error: unknown) => {
    await Promise.allSettled([prepared.cleanup()]);
    throw error;
  });
  if (sendResult.status === "not-dispatched") {
    await prepared.cleanup();
    throw new SynologyAttachmentError(
      "Synology Chat attachment request did not start. Retry, and check incomingUrl if it fails again.",
    );
  }
  if (sendResult.status === "rejected") {
    await prepared.cleanup();
    throw new SynologyAttachmentError("Synology Chat rejected the attachment request");
  }
  if (sendResult.status === "indeterminate") {
    throw new SynologyAttachmentUnconfirmedError(
      "Synology Chat attachment request acceptance could not be confirmed",
    );
  }
  return sendResult;
}
