export interface PluginHookChannelSenderContext {
  id?: string;
  [key: string]: unknown;
}

export interface PluginHookChannelChatContext {
  id?: string;
  [key: string]: unknown;
}

export interface PluginHookChannelContext {
  sender?: PluginHookChannelSenderContext;
  chat?: PluginHookChannelChatContext;
}
