import type { Model } from "../llm/types.js";

export type PreparedProviderRequest = { model: Model; body: Record<string, unknown> };

export type SessionForkContextSnapshot = {
  model: Model;
  promptCacheKey?: string;
  preparedRequest?: PreparedProviderRequest;
};
