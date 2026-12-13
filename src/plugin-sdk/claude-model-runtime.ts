// Provider policy artifacts load eagerly; keep Claude identity and thinking
// helpers on their leaf owners so policy resolution does not load transports.
export {
  rejectsClaudeAssistantPrefill,
  requiresClaudeMandatoryAdaptiveThinking,
  resolveClaudeFable5ModelIdentity,
  resolveClaudeHaiku55ModelIdentity,
  resolveClaudeModelIdentity,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeOpus55ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  resolveClaudeSonnet55ModelIdentity,
  supportsClaudeAdaptiveThinking,
  supportsClaudeFastMode,
} from "@openclaw/llm-core/model-contracts/anthropic";
export { resolveClaudeThinkingProfile } from "../plugins/provider-claude-thinking.js";
