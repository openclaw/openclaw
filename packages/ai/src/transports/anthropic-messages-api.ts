import { isRecord } from "@openclaw/normalization-core/record-coerce";

export function isMessagesWebSearchTool(tool: unknown): boolean {
  return (
    isRecord(tool) &&
    tool.name === "web_search" &&
    typeof tool.type === "string" &&
    tool.type.startsWith("web_search_")
  );
}

export const ANTHROPIC_MESSAGES_API = "anthropic-messages";
export const MANAGED_ANTHROPIC_MESSAGES_API = "openclaw-anthropic-messages-transport";

export function resolveAnthropicWireApi(api: string): string {
  return api === MANAGED_ANTHROPIC_MESSAGES_API ? ANTHROPIC_MESSAGES_API : api;
}
