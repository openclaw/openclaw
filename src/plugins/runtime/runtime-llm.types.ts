import type { StopReason } from "../../../packages/llm-core/src/types.js";
import type { ThinkLevel } from "../../auto-reply/thinking.shared.js";
import type { JsonSchemaObject } from "../../shared/json-schema.types.js";

export type LlmCompleteCaller = {
  kind: "plugin" | "context-engine" | "host" | "unknown";
  id?: string;
  name?: string;
};

export type LlmCompleteUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  costUsd?: number;
};

type LlmCompleteCommonParams = {
  model?: string;
  /** "required" fails when utility selection is unavailable instead of trying the primary. */
  useUtilityModel?: boolean | "required";
  maxTokens?: number;
  temperature?: number;
  reasoning?: ThinkLevel;
  systemPrompt?: string;
  signal?: AbortSignal;
  purpose?: string;
  agentId?: string;
};

export type LlmIsolatedAgentRuntimeCompleteParams = LlmCompleteCommonParams & {
  messages: [{ role: "user"; content: string }];
  outputSchema?: JsonSchemaObject;
  execution: {
    mode: "isolated-agent-runtime";
    authProfileId?: string;
    timeoutMs?: number;
  };
};

export type LlmCompleteParams =
  | (LlmCompleteCommonParams & {
      messages: {
        role: "system" | "user" | "assistant";
        content: string;
      }[];
      responseFormat?: Record<string, unknown>;
      requiredAuthMode?: "oauth";
      execution?: undefined;
    })
  | LlmIsolatedAgentRuntimeCompleteParams;

export type LlmCompleteErrorCode =
  | "LLM_COMPLETION_NOT_AUTHORIZED"
  | "LLM_ISOLATED_INPUT_REJECTED"
  | "LLM_ISOLATED_UNSUPPORTED"
  | "LLM_RUNTIME_UNAVAILABLE"
  | "LLM_RUNTIME_LIFECYCLE"
  | "LLM_COMPLETION_ABORTED"
  | "LLM_COMPLETION_TIMEOUT"
  | "LLM_COMPLETION_OUTPUT_REJECTED"
  | "LLM_COMPLETION_FAILED";

export type LlmCompleteResult = {
  text: string;
  provider: string;
  model: string;
  responseModel?: string;
  stopReason?: StopReason;
  agentId: string;
  usage: LlmCompleteUsage;
  execution:
    | {
        mode: "direct-provider";
        owner: { kind: "provider"; id: string };
      }
    | {
        mode: "isolated-agent-runtime";
        owner: { kind: "cli" | "harness"; id: string };
      };
  audit: {
    caller: LlmCompleteCaller;
    purpose?: string;
    sessionKey?: string;
  };
};
