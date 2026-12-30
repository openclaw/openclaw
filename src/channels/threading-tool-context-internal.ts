import type { ChannelThreadingToolContext } from "./plugins/types.public.js";

export type InternalChannelThreadingToolContext = ChannelThreadingToolContext & {
  currentSourceTurnId?: string;
};
