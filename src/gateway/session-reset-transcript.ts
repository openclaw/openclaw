import type { SessionEntry } from "../config/sessions/types.js";
import { logVerbose } from "../globals.js";
import { jsonUtf8BytesOrInfinity } from "../infra/json-utf8-bytes.js";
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
    const scope = {
      agentId: params.agentId,
      sessionEntry: params.entry,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      storePath: params.storePath,
    };
    const { maxBytes, maxMessages } = AGENT_HOOK_HISTORY_LIMITS;
    const tail = await readSessionMessagesPageWithStatsAsync(scope, {
      offset: 0,
      maxMessages: MAX_AGENT_HOOK_HISTORY_MESSAGES,
      maxBytes,
      captureReadWindow: true,
    });
    const pages: unknown[][] = [];
    let bytes = 0;
    let page = tail;
    while (tail.totalMessages <= maxMessages && !page.windowReset && !page.omittedOversized) {
      for (const message of page.messages) {
        bytes += jsonUtf8BytesOrInfinity(message);
      }
      if (bytes > maxBytes) {
        break;
      }
      pages.push(page.messages);
      if (page.olderOffset === undefined) {
        return pages.toReversed().flat();
      }
      page = await readSessionMessagesPageWithStatsAsync(scope, {
        offset: page.olderOffset,
        beforeSeq: tail.totalMessages + 1,
        expectedReadWindow: tail.readWindow,
        maxMessages,
        maxBytes,
      });
    }
    return boundAgentHookHistoryEvent("before_reset", tail, true).messages;
  } catch (err) {
    logVerbose(
      `before_reset: failed to read session messages for ${params.sessionId}; firing hook with empty messages (${String(err)})`,
    );
    return [];
  }
}
