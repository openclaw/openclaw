import { listAgentIds } from "openclaw/plugin-sdk/agent-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  listSessionEntriesByKeyAsync,
  prepareSessionEntryPatch,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";

export async function renameDiscordThreadSessions(params: {
  cfg: OpenClawConfig;
  threadId: string;
  threadName: string;
}): Promise<number> {
  const normalizedThreadId = normalizeOptionalLowercaseString(params.threadId) ?? "";
  const threadName = normalizeOptionalString(params.threadName);
  if (!normalizedThreadId || !threadName) {
    return 0;
  }

  let renamedCount = 0;
  for (const agentId of listAgentIds(params.cfg)) {
    const storePath = resolveStorePath(params.cfg.session?.store, { agentId });
    for (const { sessionKey } of await listSessionEntriesByKeyAsync({
      agentId,
      storePath,
      keySelection: { kind: "segment", segment: normalizedThreadId },
    })) {
      const updated = await prepareSessionEntryPatch({
        agentId,
        storePath,
        sessionKey,
        prepare: (entry) => (entry.topicName === threadName ? null : { topicName: threadName }),
      });
      if (updated?.topicName === threadName) {
        renamedCount += 1;
      }
    }
  }
  return renamedCount;
}
