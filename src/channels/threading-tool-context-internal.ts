import type { ChatType } from "./chat-type.js";
import type { ChannelThreadingToolContext } from "./plugins/types.public.js";

/**
 * Routes outbound confinement for a header-bound `/tools/invoke` call; never its source identity.
 * Only a user target confirms it: a DM's conversation id can read as a channel.
 */
export type InferredRoutingChatType = { chatType?: ChatType; confirmed: boolean };

export type InternalChannelThreadingToolContext = ChannelThreadingToolContext & {
  currentSourceTurnId?: string;
  inferredRoutingChatType?: InferredRoutingChatType;
};
