import type { ResolvedXAccount } from "./accounts.js";
import { normalizeXUserId, readPublishedXAllowlist, type XGitHubEntry } from "./allowlist.js";
import type { XUser } from "./api.js";
import { X_GUEST_TOOLS } from "./guest-tools.js";
import { getXRuntime } from "./runtime.js";

export type XSenderTier = "maintainer" | "guest";

export function resolveXGuestSettings(account: ResolvedXAccount) {
  return {
    enabled: account.config.guests?.enabled === true,
    maxMentionsPerAuthorPerDay: account.config.guests?.maxMentionsPerAuthorPerDay ?? 5,
    threadContextMaxPosts: account.config.guests?.threadContextMaxPosts ?? 10,
  };
}

export function resolveXSenderTier(
  account: ResolvedXAccount,
  senderId: string | undefined | null,
): XSenderTier {
  const id = senderId && normalizeXUserId(senderId);
  const allowed = [
    ...(account.config.allowFrom ?? []),
    ...readPublishedXAllowlist(getXRuntime(), account.accountId, account.config.verifiedFromGitHub),
  ];
  return id && allowed.some((entry) => normalizeXUserId(entry) === id) ? "maintainer" : "guest";
}

/** Guest mentions never reuse a maintainer's session state. */
export function resolveXMentionSessionKey(
  routeSessionKey: string,
  tier: XSenderTier,
  postId: string,
): string {
  return tier === "guest" ? `${routeSessionKey}:guest:${postId}` : routeSessionKey;
}

export function resolveXMentionSessionTier(
  routeSessionKey: string,
  sessionKey: string,
  postId: string,
): XSenderTier | undefined {
  if (sessionKey === routeSessionKey) {
    return "maintainer";
  }
  return sessionKey === resolveXMentionSessionKey(routeSessionKey, "guest", postId)
    ? "guest"
    : undefined;
}

export function resolveXGuestToolPolicy(account: ResolvedXAccount) {
  const configured = account.config.guests?.tools;
  const allow = X_GUEST_TOOLS.filter(
    (name) => !configured?.allow || configured.allow.includes(name),
  );
  // An empty allow array means unrestricted to core; an empty guest selection means no tools.
  return allow.length
    ? { allow, deny: ["skills_read", ...(configured?.deny ?? [])] }
    : { deny: ["*"] };
}

export function formatXSenderLine(
  tier: XSenderTier,
  authorId: string,
  user?: XUser,
  github?: { repo: string; entry: XGitHubEntry },
): string {
  const inline = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim();
  const username = user?.username ? `@${inline(user.username)}` : "";
  const displayName = user?.name ? `(${inline(user.name)})` : "";
  const label = [username, displayName].filter(Boolean).join(" ");
  const sender = `${label ? `${label}, ` : ""}X user id ${authorId}`;
  if (tier === "maintainer") {
    if (github) {
      return `This is from a verified user: ${sender}, GitHub @${inline(github.entry.githubLogin)} with write access to ${inline(github.repo)}.`;
    }
    return `This is from a verified user: ${sender}, on the maintainer allowlist.`;
  }
  return `This is from a guest: ${sender}. Guest tier: answer from the OpenClaw repo only; hidden helpers must use the same agent and repository. You cannot open visible work sessions, write, run commands, or read unrelated sessions for guests.`;
}
