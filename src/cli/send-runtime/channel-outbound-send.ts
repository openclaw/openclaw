import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { loadChannelOutboundAdapter } from "../../channels/plugins/outbound/load.js";
import type { ChannelId } from "../../channels/plugins/types.public.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import type { OutboundDeliveryFormattingOptions } from "../../infra/outbound/formatting.js";
import type { OutboundMediaAccess } from "../../media/load-options.js";

export type RuntimeSendOpts = {
  cfg?: OpenClawConfig;
  blocks?: unknown;
  mediaUrl?: string;
  mediaAccess?: OutboundMediaAccess;
  mediaLocalRoots?: readonly string[];
  mediaReadFile?: (filePath: string) => Promise<Buffer>;
  accountId?: string;
  threadId?: string | number | null;
  messageThreadId?: string | number;
  threadTs?: string | number;
  replyToId?: string | number | null;
  replyToMessageId?: string | number;
  silent?: boolean;
  forceDocument?: boolean;
  formatting?: OutboundDeliveryFormattingOptions;
  gifPlayback?: boolean;
  gatewayClientScopes?: readonly string[];
  /** @internal Opaque durable intent id for provider-side reconciliation. */
  deliveryQueueId?: string;
  /** @internal This attempt runs under durable queue custody, even without exact reconciliation. */
  queuedDelivery?: boolean;
  /** @internal Stable provider-send index within one payload. */
  deliveryPartIndex?: number;
  /** @internal Exact provider-send count for one payload. */
  deliveryPartCount?: number;
  /** @internal Refresh durable timing before recipient-visible or finalizing platform I/O. */
  onPlatformSendDispatch?: () => Promise<void>;
  textMode?: "markdown" | "html";
};

function resolveRuntimeReplyToId(opts: RuntimeSendOpts): string | undefined {
  const raw = opts.replyToMessageId ?? opts.replyToId;
  return raw == null ? undefined : normalizeOptionalString(String(raw));
}

export async function sendChannelOutboundMessage(
  channelId: ChannelId,
  to: string,
  text: string,
  opts: RuntimeSendOpts = {},
) {
  const outbound = await loadChannelOutboundAdapter(channelId);
  const cfg = opts.cfg ?? (await captureRuntimeConfigAsyncReader()());
  const threadId = opts.messageThreadId ?? opts.threadId ?? opts.threadTs ?? undefined;
  const replyToId = resolveRuntimeReplyToId(opts);
  const buildContext = () => ({
    cfg,
    to,
    text,
    mediaUrl: opts.mediaUrl,
    mediaAccess: opts.mediaAccess,
    mediaLocalRoots: opts.mediaLocalRoots,
    mediaReadFile: opts.mediaReadFile,
    accountId: opts.accountId,
    threadId,
    replyToId,
    silent: opts.silent,
    forceDocument: opts.forceDocument,
    formatting: opts.formatting ?? (opts.textMode === "html" ? { parseMode: "HTML" } : undefined),
    gifPlayback: opts.gifPlayback,
    gatewayClientScopes: opts.gatewayClientScopes,
    deliveryQueueId: opts.deliveryQueueId,
    queuedDelivery: opts.queuedDelivery,
    deliveryPartIndex: opts.deliveryPartIndex,
    deliveryPartCount: opts.deliveryPartCount,
    onPlatformSendDispatch: opts.onPlatformSendDispatch,
  });
  const hasMedia = Boolean(opts.mediaUrl);
  if (opts.blocks && outbound?.sendPayload) {
    return await outbound.sendPayload({
      ...buildContext(),
      payload: {
        text,
        channelData: {
          [channelId]: {
            blocks: opts.blocks,
          },
        },
      },
    });
  }
  if (hasMedia && outbound?.sendMedia) {
    return await outbound.sendMedia(buildContext());
  }
  if (!outbound?.sendText) {
    const message = `${channelId} outbound adapter is unavailable.`;
    throw new PlatformMessageNotDispatchedError(message, { cause: new Error(message) });
  }
  return await outbound.sendText(buildContext());
}
