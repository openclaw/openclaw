import type { AsyncPluginHook } from "./hook-handler.types.js";

type PluginHookChannelPairingRequestedEvent = {
  channel: string;
  accountId?: string;
  senderId: string;
  code: string;
  metadata?: Record<string, string | undefined>;
};

type PluginHookChannelPairingContext = {
  channelId: string;
  accountId?: string;
  senderId: string;
};

export type PluginHookChannelPairingRequestedHandler = AsyncPluginHook<
  PluginHookChannelPairingRequestedEvent,
  PluginHookChannelPairingContext
>;
