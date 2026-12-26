import type { Model } from "../llm/types.js";

export type PreparedProviderRequest = { model: Model; body: Record<string, unknown> };

export type SessionForkContextSnapshot = {
  modelId: string;
  model: Model;
  promptCacheKey?: string;
  preparedRequest?: PreparedProviderRequest;
};
