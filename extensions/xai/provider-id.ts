import { normalizeProviderId } from "openclaw/plugin-sdk/model-ref-parse";

const XAI_PROVIDER_IDS = new Set(["xai", "x-ai"]);

export function isXaiProviderId(provider: unknown): boolean {
  return typeof provider === "string" && XAI_PROVIDER_IDS.has(normalizeProviderId(provider));
}
