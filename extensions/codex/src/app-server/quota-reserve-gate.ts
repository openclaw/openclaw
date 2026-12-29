import {
  getSessionEntryByIdAsync,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import { hasQuotaReserve } from "./auth-profile-selection.js";
import {
  assertCodexAuthProfileOutsideQuotaReserve,
  resolveCodexAppServerAuthProfileIdForAgent,
  resolveCodexAppServerAuthProfileStore,
  type CodexAppServerAuthProfileLookup,
} from "./auth-profile.js";
import { usesManagedCodexThreadUnloading } from "./auth-start-options.js";
import { CODEX_THREAD_UNLOAD_CONFIRMATION_TIMEOUT_MS } from "./client-thread-closure.js";
import type { CodexAppServerLiveThreadOwnership } from "./client-thread-owner.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexAppServerStartOptions } from "./config.js";

/** Goal policy each resident thread was last loaded with; `true` means goals are off. */
const loadedGoalsOff = new WeakMap<CodexAppServerClient, Map<string, boolean>>();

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

/**
 * Checks the account that will serve the thread. `null` means the native Codex login, which has
 * no OpenClaw reserve; an omitted ID is resolved the way client acquisition resolves it.
 */
async function isHeldToQuotaReserve(account: CodexAttachedAccount): Promise<boolean> {
  const { config, agentDir } = account;
  if (account.authProfileId === null || !hasQuotaReserve(config)) {
    return false;
  }
  const authProfileId =
    account.authProfileId ??
    (await resolveCodexAppServerAuthProfileIdForAgent({
      config,
      agentDir,
      enforceQuotaReserve: true,
    }));
  if (!authProfileId || !config?.auth?.profiles?.[authProfileId]?.quotaReservePercent) {
    return false;
  }
  const store = await resolveCodexAppServerAuthProfileStore({ authProfileId, config, agentDir });
  return (
    store.profiles[authProfileId]?.type !== "api_key" &&
    !(await isCodexAuthProfileUserChosen({ ...account, authProfileId }))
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

function goalPolicies(client: CodexAppServerClient): Map<string, boolean> {
  let policies = loadedGoalsOff.get(client);
  if (!policies) {
    const created = new Map<string, boolean>();
    // An unloaded thread takes its policy from whoever loads it next.
    client.addNotificationHandler((notification) => {
      const event = notification.params as { threadId?: unknown } | undefined;
      if (notification.method === "thread/closed" && typeof event?.threadId === "string") {
        created.delete(event.threadId);
      }
    });
    loadedGoalsOff.set(client, created);
    policies = created;
  }
  return policies;
}

export function readCodexThreadGoalsOff(
  client: CodexAppServerClient,
  threadId: string,
): boolean | undefined {
  return loadedGoalsOff.get(client)?.get(threadId);
}

export function recordCodexThreadGoalsPolicy(
  client: CodexAppServerClient,
  threadId: string,
  goalsOff: boolean,
): void {
  goalPolicies(client).set(threadId, goalsOff);
}

/**
 * Codex ignores config when it resumes a thread it already has loaded, so changing the goal policy
 * means unloading the thread first. A reserve-protected thread that stays loaded is refused; a
 * thread that should regain goals but stays loaded keeps running with them off.
 */
export async function applyCodexThreadGoalsPolicy(params: {
  client: CodexAppServerClient;
  threadId: string;
  goalsOff: boolean;
  ownership?: CodexAppServerLiveThreadOwnership;
  start: CodexAppServerStartOptions;
  timeoutMs?: number;
}): Promise<{ released: boolean; goalsOff: boolean }> {
  const { client, threadId, goalsOff, ownership, start, timeoutMs } = params;
  const loaded = readCodexThreadGoalsOff(client, threadId);
  if (goalsOff ? loaded === true : loaded !== true) {
    return { released: false, goalsOff };
  }
  if (ownership) {
    await releaseThreadAndAwaitClose({ client, threadId, ownership, start });
  }
  const { thread } = await client.request(
    "thread/read",
    { threadId, includeTurns: false },
    { timeoutMs },
  );
  const stillLoaded = thread.status?.type !== "notLoaded";
  if (stillLoaded && goalsOff) {
    goalPolicies(client).set(threadId, false);
    throw Object.assign(
      new Error("Codex could not turn goal continuation off on a loaded thread."),
      {
        code: "auth_profile_quota_reserve",
        userMessage:
          "⚠️ OpenClaw is keeping your quota reserve. Codex still has this thread loaded with goal continuation on, so nothing was sent. Try again shortly, choose this account with /model, or start a new thread.",
      },
    );
  }
  return { released: Boolean(ownership), goalsOff: goalsOff || stillLoaded };
}

async function releaseThreadAndAwaitClose(params: {
  client: CodexAppServerClient;
  threadId: string;
  ownership: CodexAppServerLiveThreadOwnership;
  start: CodexAppServerStartOptions;
}): Promise<void> {
  const { client, threadId, ownership, start } = params;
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
      // The caller reads the thread's status afterwards; a timeout confirms nothing.
      timer = setTimeout(finish, CODEX_THREAD_UNLOAD_CONFIRMATION_TIMEOUT_MS);
      await closed;
    }
  } finally {
    clearTimeout(timer);
    dispose();
  }
}
