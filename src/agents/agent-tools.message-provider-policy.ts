/**
 * Channels can restrict tool names after runtime assembly when the active
 * transport cannot safely render or execute a class of tools.
 */
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";

const TOOL_DENY_BY_MESSAGE_PROVIDER: Readonly<Record<string, readonly string[]>> = {
  "discord-voice": ["tts"],
  voice: ["tts"],
};

export const NODE_MESSAGE_PROVIDER_TOOLS = Object.freeze([
  "canvas",
  "pdf",
  "tts",
  "view_image",
  "web_fetch",
  "web_search",
]);

const TOOL_ALLOW_BY_MESSAGE_PROVIDER: Readonly<Record<string, readonly string[]>> = {
  node: NODE_MESSAGE_PROVIDER_TOOLS,
};

/** True when the provider restricts tools, whether or not it is also a delivery channel. */
export function isToolPolicyMessageProvider(messageProvider: string | undefined): boolean {
  const normalizedProvider = normalizeOptionalLowercaseString(messageProvider);
  return (
    normalizedProvider !== undefined &&
    (Object.hasOwn(TOOL_DENY_BY_MESSAGE_PROVIDER, normalizedProvider) ||
      Object.hasOwn(TOOL_ALLOW_BY_MESSAGE_PROVIDER, normalizedProvider))
  );
}

/**
 * True when a provider's allowlist removes the tool by design rather than by an
 * operator's policy. Callers that diagnose a missing tool use this to stay quiet about
 * transports that were never meant to carry it.
 */
export function messageProviderExcludesTool(
  messageProvider: string | undefined,
  toolName: string,
): boolean {
  const normalizedProvider = normalizeOptionalLowercaseString(messageProvider);
  if (!normalizedProvider) {
    return false;
  }
  const allowedTools = TOOL_ALLOW_BY_MESSAGE_PROVIDER[normalizedProvider];
  return allowedTools !== undefined && allowedTools.length > 0 && !allowedTools.includes(toolName);
}

/** Applies message-provider filtering while preserving duplicate tool entries. */
export function filterToolsByMessageProvider<TTool extends { name: string }>(
  tools: readonly TTool[],
  messageProvider?: string,
): TTool[] {
  const normalizedProvider = normalizeOptionalLowercaseString(messageProvider);
  if (!normalizedProvider) {
    return [...tools];
  }
  const allowedTools = TOOL_ALLOW_BY_MESSAGE_PROVIDER[normalizedProvider];
  if (allowedTools && allowedTools.length > 0) {
    const allowedSet = new Set(allowedTools);
    return tools.filter((tool) => allowedSet.has(tool.name));
  }
  const deniedTools = TOOL_DENY_BY_MESSAGE_PROVIDER[normalizedProvider];
  if (!deniedTools || deniedTools.length === 0) {
    return [...tools];
  }
  const deniedSet = new Set(deniedTools);
  return tools.filter((tool) => !deniedSet.has(tool.name));
}
