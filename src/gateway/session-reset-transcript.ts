import type { SessionEntry } from "../config/sessions/types.js";
import { logVerbose } from "../globals.js";
import {
  AGENT_HOOK_HISTORY_LIMITS,
  boundAgentHookHistoryEvent,
  MAX_AGENT_HOOK_HISTORY_MESSAGES,
} from "../plugins/agent-hook-history.js";
import { readSessionMessagesPageWithStatsAsync } from "./session-transcript-readers.js";

export async function readGatewayBeforeResetPluginHookMessages(params: {
  agentId: string;
  entry?: SessionEntry;
  sessionId?: string;
  sessionKey: string;
  storePath: string;
}): Promise<unknown[]> {
  if (typeof params.sessionId !== "string" || params.sessionId.trim().length === 0) {
    return [];
  }
  try {
    const page = await readSessionMessagesPageWithStatsAsync(
      {
        agentId: params.agentId,
        sessionEntry: params.entry,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        storePath: params.storePath,
      },
      {
        ...AGENT_HOOK_HISTORY_LIMITS,
        offset: 0,
        fallbackMaxMessages: MAX_AGENT_HOOK_HISTORY_MESSAGES,
      },
    );
    return page.messages.length < page.totalMessages
      ? boundAgentHookHistoryEvent("before_reset", page, true).messages
      : page.messages;
  } catch (err) {
    logVerbose(
      `before_reset: failed to read session messages for ${params.sessionId}; firing hook with empty messages (${String(err)})`,
    );
    return [];
  }
}
