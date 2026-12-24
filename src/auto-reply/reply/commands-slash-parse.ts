import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export function splitCommandAction(trimmed: string, defaultAction = "") {
  const actionEnd = trimmed.search(/\s/);
  return {
    action:
      (actionEnd === -1 ? trimmed : trimmed.slice(0, actionEnd)).toLowerCase() || defaultAction,
    args: actionEnd === -1 ? "" : trimmed.slice(actionEnd).trim(),
  };
}

export function matchSlashCommandToken(raw: string, command: string): string | null {
  const { action, args } = splitCommandAction(raw.trim());
  return action === command ? args : null;
}

export function resolveSlashCommandName(commandBody: string): string | null {
  const match = commandBody.trim().match(/^\/([^\s:]+)(?::|\s|$)/);
  return match?.[1]?.toLowerCase() ?? null;
}

export const SEND_POLICY_COMMAND_PATTERN = /^\/send(?:\s+([a-zA-Z]+))?\s*$/i;

export function parseSendPolicyCommandBody(normalized: string): {
  hasCommand: boolean;
  mode?: "allow" | "deny" | "inherit";
} {
  const match = normalized.match(SEND_POLICY_COMMAND_PATTERN);
  if (!match) {
    return { hasCommand: false };
  }
  const token = match[1]?.toLowerCase();
  if (!token) {
    return { hasCommand: true };
  }
  if (token === "inherit" || token === "default" || token === "reset") {
    return { hasCommand: true, mode: "inherit" };
  }
  const mode =
    token === "allow" || token === "on"
      ? "allow"
      : token === "deny" || token === "off"
        ? "deny"
        : undefined;
  return { hasCommand: true, mode };
}

export function parseSlashCommandOrNull(
  raw: string,
  slash: string,
  defaultAction = "show",
): { action: string; args: string } | null {
  const trimmed = raw.trim();
  const slashLower = normalizeLowercaseStringOrEmpty(slash);
  if (!trimmed.toLowerCase().startsWith(slashLower)) {
    return null;
  }
  const charAfter = trimmed.charAt(slash.length);
  if (charAfter && !/[\s:]/.test(charAfter)) {
    return null;
  }
  return splitCommandAction(trimmed.slice(slash.length).trim(), defaultAction);
}
