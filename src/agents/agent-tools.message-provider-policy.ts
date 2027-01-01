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

function readMessageProviderTools(table: typeof TOOL_ALLOW_BY_MESSAGE_PROVIDER, provider: string) {
  return Object.hasOwn(table, provider) ? table[provider] : undefined;
}

export function isToolPolicyMessageProvider(messageProvider: string | undefined): boolean {
  const normalizedProvider = normalizeOptionalLowercaseString(messageProvider);
  return (
    normalizedProvider !== undefined &&
    (Object.hasOwn(TOOL_DENY_BY_MESSAGE_PROVIDER, normalizedProvider) ||
      Object.hasOwn(TOOL_ALLOW_BY_MESSAGE_PROVIDER, normalizedProvider))
  );
}

export function messageProviderExcludesTool(
  messageProvider: string | undefined,
  toolName: string,
): boolean {
  const normalizedProvider = normalizeOptionalLowercaseString(messageProvider);
  if (!normalizedProvider) {
    return false;
  }
  const allowedTools = readMessageProviderTools(TOOL_ALLOW_BY_MESSAGE_PROVIDER, normalizedProvider);
  return allowedTools !== undefined && allowedTools.length > 0 && !allowedTools.includes(toolName);
}

export function filterToolsByMessageProvider<TTool extends { name: string }>(
  tools: readonly TTool[],
  messageProvider?: string,
): TTool[] {
  const normalizedProvider = normalizeOptionalLowercaseString(messageProvider);
  if (!normalizedProvider) {
    return [...tools];
  }
  const allowedTools = readMessageProviderTools(TOOL_ALLOW_BY_MESSAGE_PROVIDER, normalizedProvider);
  if (allowedTools && allowedTools.length > 0) {
    const allowedSet = new Set(allowedTools);
    return tools.filter((tool) => allowedSet.has(tool.name));
  }
  const deniedTools = readMessageProviderTools(TOOL_DENY_BY_MESSAGE_PROVIDER, normalizedProvider);
  if (!deniedTools || deniedTools.length === 0) {
    return [...tools];
  }
  const deniedSet = new Set(deniedTools);
  return tools.filter((tool) => !deniedSet.has(tool.name));
}
