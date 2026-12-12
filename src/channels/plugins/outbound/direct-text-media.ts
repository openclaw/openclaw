import { chunkText } from "../../../auto-reply/chunk.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { OutboundSendDeps } from "../../../infra/outbound/deliver.js";
import { sanitizeForPlainText } from "../../../infra/outbound/sanitize-text.js";
import { resolveChannelMediaLimit } from "../../../media/configured-max-bytes.js";
import type { OutboundMediaAccess } from "../../../media/load-options.js";
import { normalizeAccountId } from "../../../routing/session-key.js";
import type { ChannelOutboundAdapter, ChannelOutboundContext } from "../outbound.types.js";

type DirectSendOptions = {
  cfg: OpenClawConfig;
  accountId?: string | null;
  replyToId?: string | null;
  mediaUrl?: string;
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  maxBytes?: number;
};

type DirectSendResult = { messageId: string; [key: string]: unknown };

type DirectSendFn<TOpts extends Record<string, unknown>, TResult extends DirectSendResult> = (
  to: string,
  text: string,
  opts: TOpts,
) => Promise<TResult>;

/** @deprecated Shipped SDK contract; use `resolveChannelMediaLimit` (`plugin-sdk/media-store`). */
export function createScopedChannelMediaMaxBytesResolver(channel: string) {
  return ({ cfg, accountId }: { cfg: OpenClawConfig; accountId?: string | null }) => {
    const limit = resolveChannelMediaLimit({
      cfg,
      channel,
      accountId: normalizeAccountId(accountId),
      direction: "outbound",
    });
    // Configured limits only, as before; platform and core defaults stay with the caller's loader.
    return limit.source === "default" || limit.source === "platform" ? undefined : limit.maxBytes;
  };
}

export function createDirectTextMediaOutbound<
  TOpts extends Record<string, unknown>,
  TResult extends DirectSendResult,
>(params: {
  channel: string;
  resolveSender: (deps: OutboundSendDeps | undefined) => DirectSendFn<TOpts, TResult>;
  resolveMaxBytes: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
  }) => number | undefined;
  buildTextOptions: (params: DirectSendOptions) => TOpts;
  buildMediaOptions: (params: DirectSendOptions) => TOpts;
}): ChannelOutboundAdapter {
  const sendDirect = async (
    { cfg, to, text, accountId, deps, replyToId }: ChannelOutboundContext,
    buildOptions: (params: DirectSendOptions) => TOpts,
    media?: { mediaUrl?: string; mediaAccess?: OutboundMediaAccess },
  ) => {
    const send = params.resolveSender(deps);
    const maxBytes = params.resolveMaxBytes({ cfg, accountId });
    const result = await send(
      to,
      text,
      buildOptions({
        cfg,
        mediaUrl: media?.mediaUrl,
        mediaAccess: media?.mediaAccess,
        mediaLocalRoots: media?.mediaAccess?.localRoots,
        mediaReadFile: media?.mediaAccess?.readFile,
        accountId,
        replyToId,
        maxBytes,
      }),
    );
    return { channel: params.channel, ...result };
  };

  const outbound: ChannelOutboundAdapter = {
    deliveryMode: "direct",
    chunker: chunkText,
    chunkerMode: "text",
    textChunkLimit: 4000,
    sanitizeText: ({ text }) => sanitizeForPlainText(text),
    sendPayload: async (ctx) => {
      const { sendTextMediaPayload } = await import("openclaw/plugin-sdk/reply-payload");
      return await sendTextMediaPayload({ channel: params.channel, ctx, adapter: outbound });
    },
    sendText: (ctx) => sendDirect(ctx, params.buildTextOptions),
    sendMedia: (ctx) => {
      const { mediaUrl, mediaAccess, mediaLocalRoots, mediaReadFile } = ctx;
      return sendDirect(ctx, params.buildMediaOptions, {
        mediaUrl,
        // Older callers pass local media access as split roots/readFile fields;
        // normalize them into the newer mediaAccess object before option building.
        mediaAccess:
          mediaAccess ??
          (mediaLocalRoots || mediaReadFile
            ? {
                ...(mediaLocalRoots?.length ? { localRoots: mediaLocalRoots } : {}),
                ...(mediaReadFile ? { readFile: mediaReadFile } : {}),
              }
            : undefined),
      });
    },
  };
  return outbound;
}
