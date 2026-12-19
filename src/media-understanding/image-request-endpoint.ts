import type { ModelApi } from "../config/types.models.js";

export function supportsImageRequestEndpoint(api: ModelApi | null | undefined): boolean {
  return api === "ollama";
}
