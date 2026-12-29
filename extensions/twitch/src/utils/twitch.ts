import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";

const fileNote = "(file not sent because this chat only supports links)";
export function formatTwitchLink(url: string) {
  return /^https?:\/\//i.test(url.trim()) && URL.canParse(url) ? url : fileNote;
}

export function normalizeTwitchChannel(channel: string): string {
  const trimmed = normalizeLowercaseStringOrEmpty(channel);
  return trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
}

export function normalizeToken(token: string): string {
  return token.startsWith("oauth:") ? token.slice(6) : token;
}

export function isAccountConfigured(
  account: {
    username?: string;
    accessToken?: string;
    clientId?: string;
  },
  resolvedToken?: string | null,
): boolean {
  const token = resolvedToken ?? account.accessToken;
  return Boolean(account.username && token && account.clientId);
}
