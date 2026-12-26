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

const PENDING_THREAD_NAME_TTL_MS = 10 * 60_000;
const PENDING_THREAD_NAME_MAX_ENTRIES = 1_000;
const pendingThreadNames = new Map<string, { name: string; expiresAt: number }>();

function prunePendingThreadNames(now: number) {
  for (const [threadId, pending] of pendingThreadNames) {
    if (pending.expiresAt <= now) {
      pendingThreadNames.delete(threadId);
    }
  }
  while (pendingThreadNames.size > PENDING_THREAD_NAME_MAX_ENTRIES) {
    const oldest = pendingThreadNames.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    pendingThreadNames.delete(oldest);
  }
}

export function consumePendingDiscordThreadName(threadId: string): string | undefined {
  const normalizedThreadId = normalizeOptionalLowercaseString(threadId) ?? "";
  if (!normalizedThreadId) {
    return undefined;
  }
  prunePendingThreadNames(Date.now());
  const pending = pendingThreadNames.get(normalizedThreadId);
  if (!pending) {
    return undefined;
  }
  pendingThreadNames.delete(normalizedThreadId);
  return pending.name;
}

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
        preserveActivity: true,
        prepare: (entry) => (entry.topicName === threadName ? null : { topicName: threadName }),
      });
      if (updated?.topicName === threadName) {
        renamedCount += 1;
      }
    }
  }
  if (renamedCount > 0) {
    pendingThreadNames.delete(normalizedThreadId);
  } else {
    const now = Date.now();
    pendingThreadNames.set(normalizedThreadId, {
      name: threadName,
      expiresAt: now + PENDING_THREAD_NAME_TTL_MS,
    });
    prunePendingThreadNames(now);
  }
  return renamedCount;
}
