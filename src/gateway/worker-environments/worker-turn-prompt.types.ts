import type { ProviderStateScope } from "@openclaw/ai/internal/runtime";
import type { FastMode } from "../../shared/fast-mode.js";

export type WorkerTurnPromptCacheContext = Readonly<{
  promptCacheKey?: string;
  providerStateScope?: ProviderStateScope;
  fastMode?: FastMode;
  fastModeStartedAtMs?: number;
  fastModeAutoOnSeconds?: number;
}>;
