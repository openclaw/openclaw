import { Agent as CoreAgent, type AgentOptions } from "../../../packages/agent-core/src/agent.js";
import { openClawAgentCoreRuntime } from "../../plugin-sdk/agent-core.js";

export { runAgentLoop } from "../../../packages/agent-core/src/agent-loop.js";

export class Agent extends CoreAgent {
  constructor(options: AgentOptions = {}) {
    super({ runtime: openClawAgentCoreRuntime, ...options });
  }
}

export {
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
