import type { ChannelOutboundAdapter } from "../runtime-api.js";

export type FeishuOutboundSendMedia = (
  params: Parameters<NonNullable<ChannelOutboundAdapter["sendMedia"]>>[0] & {
    propagateMediaUploadFailure?: boolean;
    filename?: string;
    routingFileName?: string;
  },
) => ReturnType<NonNullable<ChannelOutboundAdapter["sendMedia"]>>;

export type FeishuOutboundSendPayload = (
  params: Parameters<NonNullable<ChannelOutboundAdapter["sendPayload"]>>[0] & {
    mediaRoutingFileNames?: readonly (string | undefined)[];
  },
) => ReturnType<NonNullable<ChannelOutboundAdapter["sendPayload"]>>;
