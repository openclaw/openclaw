/** OpenClaw-owned agent runtime facade; the plugin SDK module owns the adapter. */
export {
  Agent,
  bashExecutionToText,
  calculateContextTokens,
  estimateContextTokens,
  estimateTokens,
  BRANCH_SUMMARY_PREFIX,
  BRANCH_SUMMARY_SUFFIX,
  COMPACTION_SUMMARY_PREFIX,
  COMPACTION_SUMMARY_SUFFIX,
  IMAGE_BLOCK_TOKENS,
} from "../../plugin-sdk/agent-core.js";
export type {
  AfterToolCallContext,
  AfterToolCallResult,
  AgentEvent,
  AgentMessage,
  AgentOptions,
  AgentState,
  AgentTool,
  AgentToolResult,
  AgentToolUpdateCallback,
  CompactionPreparation,
  CompactionResult,
  SessionTreeEntry,
  StreamFn,
  ThinkingLevel,
} from "../../plugin-sdk/agent-core.js";
