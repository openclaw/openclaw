import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveConfiguredOpenAIBaseUrl } from "./shared.js";

export const DEFAULT_OPENAI_IMAGE_BASE_URL = "https://api.openai.com/v1";

export function isPublicOpenAIImageBaseUrl(baseUrl: string): boolean {
  const parsed = URL.parse(baseUrl.trim());
  if (!parsed) {
    return false;
  }
  const pathName = parsed.pathname.replace(/\/+$/, "");
  return (
    parsed.protocol === "https:" &&
    parsed.hostname.toLowerCase() === "api.openai.com" &&
    parsed.port === "" &&
    parsed.username === "" &&
    parsed.password === "" &&
    parsed.search === "" &&
    parsed.hash === "" &&
    (parsed.pathname === "/" || pathName === "/v1")
  );
}

export function resolveConfiguredOpenAIImageBaseUrl(
  cfg: OpenClawConfig | undefined,
  model: string,
) {
  const modelId = model.trim().replace(/^openai\//u, "");
  const models = cfg?.models?.providers?.openai?.models;
  const entry = models?.find((row) => row.id.trim().replace(/^openai\//u, "") === modelId);
  const baseUrl = entry?.baseUrl?.trim() || resolveConfiguredOpenAIBaseUrl(cfg);
  return isPublicOpenAIImageBaseUrl(baseUrl) ? DEFAULT_OPENAI_IMAGE_BASE_URL : baseUrl;
}
