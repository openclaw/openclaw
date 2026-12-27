import {
  getSessionEntryByIdAsync,
  resolveStorePath,
} from "openclaw/plugin-sdk/session-store-runtime";
import { hasQuotaReserve } from "./auth-profile-selection.js";
import {
  assertCodexAuthProfileOutsideQuotaReserve,
  type CodexAppServerAuthProfileLookup,
} from "./auth-profile.js";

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
