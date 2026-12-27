import { logVerbose } from "../globals.js";
import { readAgentHookHistoryTail } from "./agent-hook-history-reader.js";

export async function readGatewayBeforeResetPluginHookMessages(params: {
  agentId: string;
  sessionId?: string;
  sessionKey: string;
  storePath: string;
}): Promise<unknown[]> {
  if (typeof params.sessionId !== "string" || params.sessionId.trim().length === 0) {
    return [];
  }
  try {
    const tail = await readAgentHookHistoryTail({
      agentId: params.agentId,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      storePath: params.storePath,
    });
    return tail.messages;
  } catch (err) {
    logVerbose(
      `before_reset: failed to read session messages for ${params.sessionId}; firing hook with empty messages (${String(err)})`,
    );
    return [];
  }
}
