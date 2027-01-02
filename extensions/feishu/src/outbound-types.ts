import type { ChannelOutboundAdapter } from "../runtime-api.js";

export type FeishuOutboundSendMedia = (
  params: Parameters<NonNullable<ChannelOutboundAdapter["sendMedia"]>>[0] & {
    propagateMediaUploadFailure?: boolean;
    filename?: string;
  },
) => ReturnType<NonNullable<ChannelOutboundAdapter["sendMedia"]>>;
