import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getActiveManagedProxyLoopbackMode } from "../infra/net/proxy/active-proxy-state.js";

export {
  rejectsClaudeAssistantPrefill,
  requiresClaudeMandatoryAdaptiveThinking,
  resolveClaudeFable5ModelIdentity,
  resolveClaudeHaiku55ModelIdentity,
  resolveClaudeModelIdentity,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeOpus55ModelIdentity,
  resolveClaudeOpusSonnet56ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  resolveClaudeSonnet55ModelIdentity,
  supportsClaudeAdaptiveThinking,
  supportsClaudeFastMode,
} from "@openclaw/llm-core/model-contracts/anthropic";
export { isOfficialAnthropicMessagesEndpoint } from "../../packages/ai/src/transports/anthropic-endpoint.js";
export { resolveClaudeThinkingProfile } from "../plugins/provider-claude-thinking.js";

export function allowsAnthropicHostedWebFetch(config?: OpenClawConfig): boolean {
  const fetch = config?.tools?.web?.fetch;
  return (
    getActiveManagedProxyLoopbackMode() === undefined &&
    fetch?.enabled !== false &&
    !fetch?.provider?.trim() &&
    fetch?.maxChars === undefined &&
    fetch?.maxCharsCap === undefined &&
    fetch?.maxRedirects === undefined &&
    fetch?.maxResponseBytes === undefined &&
    fetch?.timeoutSeconds === undefined &&
    fetch?.readability === undefined &&
    fetch?.cacheTtlMinutes === undefined &&
    !fetch?.ssrfPolicy?.blockedHostnames?.length &&
    !Object.keys(fetch?.headers ?? {}).length &&
    !fetch?.userAgent?.trim() &&
    !fetch?.useTrustedEnvProxy
  );
}
