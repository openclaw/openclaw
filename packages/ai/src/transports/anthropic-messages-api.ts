export const ANTHROPIC_MESSAGES_API = "anthropic-messages";
export const MANAGED_ANTHROPIC_MESSAGES_API = "openclaw-anthropic-messages-transport";

export function resolveAnthropicWireApi(api: string): string {
  return api === MANAGED_ANTHROPIC_MESSAGES_API ? ANTHROPIC_MESSAGES_API : api;
}
