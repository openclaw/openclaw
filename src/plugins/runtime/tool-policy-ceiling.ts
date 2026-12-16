import { captureRequesterOrigin } from "../../agents/requester-origin.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { resolveSessionParentSessionKey } from "../../channels/plugins/session-conversation.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSessionKeyConversationScope } from "../../sessions/session-conversation-scope.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
} from "../../utils/delivery-context.read.js";

export async function readToolPolicyCeilingOrigin(
  config: OpenClawConfig,
  sessionKey: string | undefined,
) {
  const key = sessionKey?.trim();
  if (!key) {
    return undefined;
  }
  const agentId = parseAgentSessionKey(key)?.agentId;
  if (!agentId) {
    return undefined;
  }
  const entry = await readSessionEntryReadOnlyInWorker({
    agentId,
    sessionKey: key,
    storePath: resolveSessionStorePathCore(config.session?.store, { agentId }),
    readConsistency: "latest",
  });
  const delivery = deliveryContextFromSession(entry);
  const origin = sessionDeliveryOrigin(entry);
  const chatType = normalizeChatType(entry?.chatType ?? origin?.chatType);
  if (chatType === "direct") {
    return undefined;
  }
  return captureRequesterOrigin({
    sessionKey: key,
    messageProvider: delivery?.channel ?? origin?.provider,
    agentAccountId: delivery?.accountId ?? origin?.accountId,
    chatType,
    groupId: entry?.groupId,
    // A thread session falls back to its parent room's entry, as ordinary thread turns do.
    groupParentId: resolveSessionKeyConversationScope(resolveSessionParentSessionKey(key))?.id,
    groupChannel: entry?.groupChannel,
    groupSpace: entry?.space,
  });
}
