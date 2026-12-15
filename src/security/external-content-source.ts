import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export type HookExternalContentSource = "email" | "gmail" | "webhook";

export function resolveHookExternalContentSource(
  sessionKey: string,
): HookExternalContentSource | undefined {
  const normalized = normalizeLowercaseStringOrEmpty(sessionKey);
  if (normalized.startsWith("hook:gmail:")) {
    return "gmail";
  }
  if (normalized.startsWith("hook:")) {
    return "webhook";
  }
  return undefined;
}

export function mapHookExternalContentSource(
  source: HookExternalContentSource,
): "email" | "webhook" {
  return source === "webhook" ? "webhook" : "email";
}

export function isExternalHookSession(sessionKey: string): boolean {
  return resolveHookExternalContentSource(sessionKey) !== undefined;
}
