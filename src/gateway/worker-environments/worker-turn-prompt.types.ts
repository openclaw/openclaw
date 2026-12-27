import type { ProviderStateScope } from "@openclaw/ai/internal/runtime";
import type { AgentRuntimePlan } from "../../agents/runtime-plan/types.js";
import type { FastMode } from "../../shared/fast-mode.js";

export type WorkerTurnPromptCacheContext = Readonly<{
  resolveCachePreference?: AgentRuntimePlan["transport"]["resolveCachePreference"];
  promptCacheKey?: string;
  providerStateScope?: ProviderStateScope;
  fastMode?: FastMode;
  fastModeStartedAtMs?: number;
  fastModeAutoOnSeconds?: number;
}>;
