import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { PluginHookAgentContext } from "./hook-agent-context.types.js";
import type { AsyncPluginHook } from "./hook-handler.types.js";

export type PluginHookModelRequestKind = "turn" | "compaction" | "side_question" | "background";

export type PluginHookBeforeModelRequestEvent = {
  runtime: "embedded" | "cli";
  requestKind: PluginHookModelRequestKind;
  payload: unknown;
  provider: string;
  model: string;
  messages: readonly unknown[];
  contextSpans?: readonly { containerText: string; start: number; end: number }[];
};

export type PluginHookBeforeModelRequestResult = { payload: unknown };

export type ModelRequestHooks = {
  before_model_request: AsyncPluginHook<
    PluginHookBeforeModelRequestEvent,
    PluginHookAgentContext,
    PluginHookBeforeModelRequestResult
  >;
};

export const MODEL_HOOK_METADATA = {
  before_model_request: {
    conversationAccess: true,
    promptInjection: true,
    get modifyingTimeoutMs() {
      return resolveTimeoutMs("plugins.hook-model-types.modifying", 10_000);
    },
  },
  model_call_started: {},
  model_call_ended: {},
  llm_input: { conversationAccess: true },
  llm_output: { conversationAccess: true },
} as const;
