import {
  getSessionEntryByIdAsync,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import { hasQuotaReserve } from "./auth-profile-selection.js";
import {
  assertCodexAuthProfileOutsideQuotaReserve,
  type CodexAppServerAuthProfileLookup,
} from "./auth-profile.js";
import { usesManagedCodexThreadUnloading } from "./auth-start-options.js";
import { CODEX_THREAD_UNLOAD_CONFIRMATION_TIMEOUT_MS } from "./client-thread-closure.js";
import type { CodexAppServerLiveThreadOwnership } from "./client-thread-owner.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexAppServerStartOptions } from "./config.js";

const goalsOffThreads = new WeakMap<CodexAppServerClient, Set<string>>();

type CodexAttachedAccount = {
  authProfileId?: string | null;
  config?: CodexAppServerAuthProfileLookup["config"];
  agentDir?: string;
  session?: { agentId?: string; sessionId?: string; storePath?: string };
};

export async function isCodexAuthProfileUserChosen({
  authProfileId,
  config,
  session,
}: CodexAttachedAccount): Promise<boolean> {
  if (!authProfileId || !session?.sessionId || !session.agentId) {
    return false;
  }
  const found = await getSessionEntryByIdAsync({
    agentId: session.agentId,
    sessionId: session.sessionId,
    storePath:
      session.storePath ?? resolveStorePath(config?.session?.store, { agentId: session.agentId }),
  });
  return (
    found?.entry.authProfileOverride === authProfileId &&
    found.entry.authProfileOverrideSource !== "auto" &&
    found.entry.authProfileOverrideCompactionCount === undefined
  );
}

/** `null` means the native Codex login, which has no OpenClaw reserve. */
async function isHeldToQuotaReserve(account: CodexAttachedAccount): Promise<boolean> {
  const { authProfileId, config } = account;
  if (authProfileId === null || !hasQuotaReserve(config)) {
    return false;
  }
  if (authProfileId === undefined) {
    return true;
  }
  return (
    Boolean(config?.auth?.profiles?.[authProfileId]?.quotaReservePercent) &&
    !(await isCodexAuthProfileUserChosen(account))
  );
}

export async function assertCodexAttachedAccountOutsideReserve(
  account: CodexAttachedAccount,
): Promise<void> {
  const { authProfileId, config, agentDir } = account;
  if (authProfileId && (await isHeldToQuotaReserve(account))) {
    await assertCodexAuthProfileOutsideQuotaReserve({ authProfileId, config, agentDir });
  }
}

/**
 * Codex starts goal continuation turns itself, without asking OpenClaw, so a thread on a
 * reserve-protected account is loaded with goals off.
 */
export async function codexQuotaReserveThreadConfig(
  account: CodexAttachedAccount,
): Promise<{ "features.goals": false } | undefined> {
  return (await isHeldToQuotaReserve(account)) ? { "features.goals": false } : undefined;
}

export function recordCodexThreadGoalsPolicy(
  client: CodexAppServerClient,
  threadId: string,
  goalsOff: boolean,
): void {
  const threads = goalsOffThreads.get(client) ?? new Set<string>();
  if (goalsOff) {
    threads.add(threadId);
  } else {
    threads.delete(threadId);
  }
  goalsOffThreads.set(client, threads);
}

/**
 * Codex ignores config when it resumes a thread it already has loaded, so a thread loaded with
 * goals on has to be unloaded before the goals-off resume can apply.
 */
export async function releaseCodexThreadLoadedWithGoals(params: {
  client: CodexAppServerClient;
  threadId: string;
  ownership: CodexAppServerLiveThreadOwnership;
  start: CodexAppServerStartOptions;
}): Promise<boolean> {
  const { client, threadId, ownership, start } = params;
  if (goalsOffThreads.get(client)?.has(threadId)) {
    return false;
  }
  let finish = () => {};
  const closed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const dispose = client.addNotificationHandler((notification) => {
    const event = notification.params as { threadId?: unknown } | undefined;
    if (notification.method === "thread/closed" && event?.threadId === threadId) {
      finish();
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await ownership.release(threadId);
    if (usesManagedCodexThreadUnloading(start)) {
      timer = setTimeout(finish, CODEX_THREAD_UNLOAD_CONFIRMATION_TIMEOUT_MS);
      await closed;
    }
  } finally {
    clearTimeout(timer);
    dispose();
  }
  return true;
}
