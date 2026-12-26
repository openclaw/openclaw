import { listAgentIds } from "openclaw/plugin-sdk/agent-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveAgentIdFromSessionKey } from "openclaw/plugin-sdk/routing";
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
const SETTLE_RETRY_MS = 2_000;
const SETTLE_MAX_ATTEMPTS = 15;

type RenameParams = {
  cfg: OpenClawConfig;
  threadId: string;
  threadName: string;
  boundSessionKey?: string;
  boundAgentId?: string;
  onlyReplaceNames?: string[];
};

type PendingThreadName = {
  name: string;
  expiresAt: number;
  settleParams: Omit<RenameParams, "threadName">;
  settleAttemptsLeft: number;
  timer?: ReturnType<typeof setTimeout>;
};

const pendingThreadNames = new Map<string, PendingThreadName>();

function clearPendingThreadName(threadId: string) {
  const pending = pendingThreadNames.get(threadId);
  if (pending?.timer) {
    clearTimeout(pending.timer);
  }
  pendingThreadNames.delete(threadId);
}

function prunePendingThreadNames(now: number) {
  for (const [threadId, pending] of pendingThreadNames) {
    if (pending.expiresAt <= now) {
      clearPendingThreadName(threadId);
    }
  }
  while (pendingThreadNames.size > PENDING_THREAD_NAME_MAX_ENTRIES) {
    const oldest = pendingThreadNames.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    clearPendingThreadName(oldest);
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
  clearPendingThreadName(normalizedThreadId);
  return pending.name;
}

function scheduleSettle(threadId: string) {
  const pending = pendingThreadNames.get(threadId);
  if (!pending || pending.timer || pending.settleAttemptsLeft <= 0) {
    return;
  }
  pending.timer = setTimeout(() => {
    const current = pendingThreadNames.get(threadId);
    if (!current) {
      return;
    }
    current.timer = undefined;
    current.settleAttemptsLeft -= 1;
    void applyRename(
      { ...current.settleParams, threadName: current.name },
      { scheduleSettle: true },
    ).catch(() => {
      scheduleSettle(threadId);
    });
  }, SETTLE_RETRY_MS);
  pending.timer.unref?.();
}

async function applyRename(
  params: RenameParams,
  options: { scheduleSettle: boolean },
): Promise<number> {
  const normalizedThreadId = normalizeOptionalLowercaseString(params.threadId) ?? "";
  const threadName = normalizeOptionalString(params.threadName);
  if (!normalizedThreadId || !threadName) {
    return 0;
  }
  const onlyReplaceNames = params.onlyReplaceNames
    ?.map((name) => normalizeOptionalString(name))
    .filter((name): name is string => Boolean(name));

  const targets = new Map<string, { agentId: string; sessionKey: string }>();
  for (const agentId of listAgentIds(params.cfg)) {
    const storePath = resolveStorePath(params.cfg.session?.store, { agentId });
    for (const { sessionKey } of await listSessionEntriesByKeyAsync({
      agentId,
      storePath,
      keySelection: { kind: "segment", segment: normalizedThreadId },
    })) {
      targets.set(`${agentId}\0${sessionKey}`, { agentId, sessionKey });
    }
  }
  const boundSessionKey = normalizeOptionalString(params.boundSessionKey);
  if (boundSessionKey && !/^agent:[^:]+:main$/u.test(boundSessionKey)) {
    const boundAgentId =
      normalizeOptionalString(params.boundAgentId) ?? resolveAgentIdFromSessionKey(boundSessionKey);
    if (boundAgentId) {
      targets.set(`${boundAgentId}\0${boundSessionKey}`, {
        agentId: boundAgentId,
        sessionKey: boundSessionKey,
      });
    }
  }

  let renamedCount = 0;
  let yieldedToExistingName = false;
  for (const { agentId, sessionKey } of targets.values()) {
    const storePath = resolveStorePath(params.cfg.session?.store, { agentId });
    let yielded = false;
    const updated = await prepareSessionEntryPatch({
      agentId,
      storePath,
      sessionKey,
      preserveActivity: true,
      prepare: (entry) => {
        if (entry.topicName === threadName) {
          return null;
        }
        if (
          onlyReplaceNames &&
          entry.topicName !== undefined &&
          !onlyReplaceNames.includes(entry.topicName)
        ) {
          yielded = true;
          return null;
        }
        return { topicName: threadName };
      },
    });
    if (yielded) {
      yieldedToExistingName = true;
    } else if (updated?.topicName === threadName) {
      renamedCount += 1;
    }
  }

  if (renamedCount > 0) {
    const pending = pendingThreadNames.get(normalizedThreadId);
    if (!pending || pending.name === threadName) {
      clearPendingThreadName(normalizedThreadId);
    }
    return renamedCount;
  }
  if (yieldedToExistingName) {
    if (pendingThreadNames.get(normalizedThreadId)?.name === threadName) {
      clearPendingThreadName(normalizedThreadId);
    }
    return 1;
  }

  const existingPending = pendingThreadNames.get(normalizedThreadId);
  if (onlyReplaceNames && existingPending && existingPending.name !== threadName) {
    return 1;
  }
  const now = Date.now();
  const settleParams: Omit<RenameParams, "threadName"> = {
    cfg: params.cfg,
    threadId: normalizedThreadId,
    ...(boundSessionKey ? { boundSessionKey } : {}),
    ...(params.boundAgentId ? { boundAgentId: params.boundAgentId } : {}),
    ...(onlyReplaceNames ? { onlyReplaceNames } : {}),
  };
  if (existingPending) {
    existingPending.name = threadName;
    existingPending.expiresAt = now + PENDING_THREAD_NAME_TTL_MS;
    existingPending.settleParams = settleParams;
    existingPending.settleAttemptsLeft = SETTLE_MAX_ATTEMPTS;
  } else {
    pendingThreadNames.set(normalizedThreadId, {
      name: threadName,
      expiresAt: now + PENDING_THREAD_NAME_TTL_MS,
      settleParams,
      settleAttemptsLeft: SETTLE_MAX_ATTEMPTS,
    });
  }
  prunePendingThreadNames(now);
  if (options.scheduleSettle) {
    scheduleSettle(normalizedThreadId);
  }
  return 0;
}

export async function renameDiscordThreadSessions(params: RenameParams): Promise<number> {
  return applyRename(params, { scheduleSettle: true });
}
