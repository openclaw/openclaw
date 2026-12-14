import type { ChatType } from "./chat-type.js";
import type { ChannelThreadingToolContext } from "./plugins/types.public.js";

/**
 * The conversation kind a header-bound `/tools/invoke` call's target reads as. It routes outbound
 * confinement only and is never the call's source identity: such a call leaves `currentChatType`
 * unset, so other tools and channel actions see no source kind. Only a target naming a user
 * confirms the kind, since a DM can be addressed by a conversation id that reads as a channel.
 */
export type InferredRoutingChatType = { chatType?: ChatType; confirmed: boolean };

/** Host-only turn correlation carried beside the plugin-facing threading contract. */
export type InternalChannelThreadingToolContext = ChannelThreadingToolContext & {
  currentSourceTurnId?: string;
  inferredRoutingChatType?: InferredRoutingChatType;
};
