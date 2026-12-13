import type { ChannelThreadingToolContext } from "./plugins/types.public.js";

/** Host-only turn correlation carried beside the plugin-facing threading contract. */
export type InternalChannelThreadingToolContext = ChannelThreadingToolContext & {
  currentSourceTurnId?: string;
  /**
   * `currentChatType` was read from a header-bound target, not from how the channel's ingress
   * classifies that conversation, so chat-type confinement must not trust it.
   */
  currentChatTypeUnconfirmed?: true;
};
