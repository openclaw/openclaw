import { fetchAssistantIdentity } from "../../app/assistant-identity.ts";
import { pendingReconnectReply } from "../../app/connection-bootstrap.ts";
import { isUiSelectedGlobalSessionKey } from "../../lib/sessions/session-key.ts";
import { resolveAgentIdForSession } from "./chat-avatar.ts";
import { retireChatModelSelectionOwnership } from "./chat-session.ts";
import type { ChatPageHost } from "./chat-state-host.ts";

export async function loadPageAssistantIdentity(state: ChatPageHost) {
  if (!state.client || !state.connected) {
    return;
  }
  const client = state.client;
  const sessionKey = state.sessionKey.trim();
  const agentId = resolveAgentIdForSession(state);
  const requestVersion = ++state.assistantIdentityRequestVersion;
  const current = () =>
    state.client === client &&
    state.connected &&
    state.assistantIdentityRequestVersion === requestVersion &&
    state.sessionKey.trim() === sessionKey &&
    resolveAgentIdForSession(state) === agentId;
  const reply = pendingReconnectReply(client);
  if (reply && (!(await reply) || !current())) {
    return;
  }
  try {
    const identity = await fetchAssistantIdentity(client, agentId);
    if (!identity || !current()) {
      return;
    }
    if (
      state.assistantAgentId !== (identity.agentId ?? null) &&
      isUiSelectedGlobalSessionKey(state, state.sessionKey)
    ) {
      retireChatModelSelectionOwnership(state);
    }
    state.assistantName = identity.name;
    state.assistantAvatar = identity.avatar;
    state.assistantAvatarStatus = identity.avatarStatus ?? null;
    state.assistantAvatarReason = identity.avatarReason ?? null;
    state.assistantAgentId = identity.agentId ?? null;
  } catch {}
}
