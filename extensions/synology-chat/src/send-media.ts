import type { ChannelMessageSendMediaContext } from "openclaw/plugin-sdk/channel-outbound";
import { sendHostedFileUrl } from "./client.js";
import { prepareSynologyHostedMedia } from "./outbound-media.js";
import type { ResolvedSynologyChatAccount } from "./types.js";

export async function sendSynologyAttachment(
  params: {
    account: ResolvedSynologyChatAccount;
    to: string;
    mediaUrl: string;
    caption?: string;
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
  });
  const sendResult = await sendHostedFileUrl(
    account.incomingUrl,
    prepared.url,
    params.to,
    account.allowInsecureSsl,
    params.onPlatformSendDispatch,
    params.caption,
  ).catch(async (error: unknown) => {
    await Promise.allSettled([prepared.cleanup()]);
    throw error;
  });
  if (sendResult.status === "not-dispatched") {
    await prepared.cleanup();
    throw new Error(
      "Synology Chat attachment request did not start. Retry, and check incomingUrl if it fails again.",
    );
  }
  if (sendResult.status === "rejected") {
    await prepared.cleanup();
    throw new Error("Synology Chat rejected the attachment request");
  }
  if (sendResult.status === "indeterminate") {
    throw new Error("Synology Chat attachment request acceptance could not be confirmed");
  }
  return sendResult;
}
