import type { Static } from "typebox";
import { Type } from "typebox";
import {
  AGENT_MENTION_ID_MAX_LENGTH,
  AGENT_MENTION_ID_PATTERN,
  MAX_AGENT_MENTIONS,
} from "../agent-mention-limits.js";
import { closedObject } from "./closed-object.js";

export {
  AGENT_MENTION_DELIVERY_STATES,
  AGENT_MENTION_ID_MAX_LENGTH,
  AGENT_MENTION_ID_PATTERN,
  MAX_AGENT_MENTIONS,
  type AgentMentionsDelivery,
} from "../agent-mention-limits.js";

/**
 * Explicit agent selections bound to UTF-16 offsets in the submitted message text.
 * Kept separate from human `mentions`: agent mentions never reach the mention inbox.
 */
export const AgentMentionSchema = closedObject({
  agentId: Type.String({
    minLength: 1,
    maxLength: AGENT_MENTION_ID_MAX_LENGTH,
    pattern: AGENT_MENTION_ID_PATTERN,
  }),
  start: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  end: Type.Integer({ minimum: 2, maximum: Number.MAX_SAFE_INTEGER }),
});
export const AgentMentionsSchema = Type.Array(AgentMentionSchema, {
  maxItems: MAX_AGENT_MENTIONS,
});

export type AgentMention = Static<typeof AgentMentionSchema>;
