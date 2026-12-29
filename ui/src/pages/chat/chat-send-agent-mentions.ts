import { isIncognitoSessionKey } from "../../../../src/shared/incognito-session-key.js";
import { readAgentReferences, type AgentReference } from "../../lib/chat/agent-references.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { trimHumanMentions } from "../../lib/chat/human-mentions.ts";
import { resolveUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import type { ChatHost } from "./chat-send-contract.ts";

/**
 * Agent spans are derived once, when delivery of a queued input first begins, and then stored
 * with the input. Replays and retries send these exact spans: the gateway treats the same
 * text with different spans as a different request, so a roster change between attempts must
 * never alter an input already in flight. Spans index the trimmed text that is submitted.
 */
export function freezeQueuedAgentMentions(
  host: ChatHost,
  item: ChatQueueItem,
  sessionKey: string,
): readonly AgentReference[] | undefined {
  if (
    item.agentMentions ||
    item.intent ||
    item.localCommandName ||
    item.widgetPrompt ||
    isIncognitoSessionKey(sessionKey)
  ) {
    return item.agentMentions;
  }
  const submitted = trimHumanMentions(item.text, item.mentions);
  const references = readAgentReferences(submitted.text, host.agentsList?.agents, {
    humanMentions: submitted.mentions,
    selfAgentId: item.agentId ?? resolveUiConversationIdentity(host, sessionKey).agentId,
  });
  return references.length ? references : undefined;
}
