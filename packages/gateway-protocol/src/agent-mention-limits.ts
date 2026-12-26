// Shared wire limits stay independent of schema construction for browser readers.
export const MAX_AGENT_MENTIONS = 4;
export const AGENT_MENTION_ID_MAX_LENGTH = 64;
/** Agent ids are normalized lowercase slugs; mentions bind to the literal `@<agentId>` text. */
export const AGENT_MENTION_ID_PATTERN = `^[a-z0-9][a-z0-9_-]{0,${AGENT_MENTION_ID_MAX_LENGTH - 1}}$`;
/** `chat.send` acknowledgment hint describing whether mentioned agents can be reached. */
export const AGENT_MENTION_DELIVERY_STATES = ["delegated", "unavailable"] as const;
export type AgentMentionsDelivery = (typeof AGENT_MENTION_DELIVERY_STATES)[number];
