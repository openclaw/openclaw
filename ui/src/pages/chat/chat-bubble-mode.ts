import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import type { UiSettings } from "../../app/settings-contract.ts";
import {
  areStoredUiSessionKeysEquivalent,
  normalizeStoredUiSessionKey,
  parseAgentSessionKey,
} from "../../lib/sessions/session-key.ts";

type ChatBubbleSettings = Pick<
  UiSettings,
  "chatBubbleSessionKeys" | "chatBubbleDisabledSessionKeys"
>;

export function normalizeChatBubbleSessionKeys(value: unknown): string[] | undefined {
  const keys = normalizeUniqueTrimmedStringList(value);
  const normalized = [...new Set(keys.map(normalizeStoredUiSessionKey))];
  return normalized.length > 0 ? normalized : undefined;
}

export function isChatHomeSession(sessionKey: string, mainKey = "main"): boolean {
  const key = normalizeStoredUiSessionKey(sessionKey);
  const rest = parseAgentSessionKey(key)?.rest ?? key;
  return rest === "main" || rest === mainKey.trim().toLowerCase() || key === "global";
}

export function isChatBubbleMode(
  settings: ChatBubbleSettings,
  sessionKey: string,
  labEnabled = false,
  mainKey = "main",
): boolean {
  if (!labEnabled) {
    return false;
  }
  const includes = (keys: string[] | undefined) =>
    keys?.some((key) => areStoredUiSessionKeysEquivalent(key, sessionKey));
  if (includes(settings.chatBubbleDisabledSessionKeys)) {
    return false;
  }
  if (includes(settings.chatBubbleSessionKeys)) {
    return true;
  }
  return isChatHomeSession(sessionKey, mainKey);
}

export function setChatBubbleMode(
  settings: ChatBubbleSettings,
  sessionKey: string,
  enabled: boolean,
): Partial<UiSettings> {
  const key = normalizeStoredUiSessionKey(sessionKey);
  if (!key) {
    return {};
  }
  const withoutSession = (keys: string[] | undefined) =>
    (normalizeChatBubbleSessionKeys(keys) ?? []).filter(
      (candidate) => !areStoredUiSessionKeysEquivalent(candidate, key),
    );
  const on = withoutSession(settings.chatBubbleSessionKeys);
  const off = withoutSession(settings.chatBubbleDisabledSessionKeys);
  (enabled ? on : off).push(key);
  return {
    chatBubbleSessionKeys: on.length > 0 ? on : undefined,
    chatBubbleDisabledSessionKeys: off.length > 0 ? off : undefined,
  };
}
