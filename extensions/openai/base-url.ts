import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";

export const OPENAI_CODEX_RESPONSES_BASE_URL = "https://chatgpt.com/backend-api/codex";

export async function resolveOpenAICodexModelsEndpoint(): Promise<string> {
  const { resolveProviderRequestPolicy } = await import("openclaw/plugin-sdk/provider-http");
  const clientVersion =
    resolveProviderRequestPolicy({ provider: "openai", baseUrl: OPENAI_CODEX_RESPONSES_BASE_URL })
      .attributionHeaders?.version ?? "99.0.0";
  return `${OPENAI_CODEX_RESPONSES_BASE_URL}/models?client_version=${encodeURIComponent(clientVersion)}`;
}

export const OPENAI_API_BASE_URL = "https://api.openai.com/v1";

export function resolveConfiguredOpenAIImageModel(cfg: OpenClawConfig | undefined, model?: string) {
  const modelId = model?.trim().replace(/^openai\//u, "");
  return modelId
    ? cfg?.models?.providers?.openai?.models?.find(
        (candidate) => candidate.id.trim().replace(/^openai\//u, "") === modelId,
      )
    : undefined;
}

export function resolveConfiguredOpenAIImageBaseUrl(
  cfg: OpenClawConfig | undefined,
  model?: string,
) {
  const provider = cfg?.models?.providers?.openai;
  const entry = resolveConfiguredOpenAIImageModel(cfg, model);
  const baseUrl =
    entry?.baseUrl?.trim() || normalizeOptionalString(provider?.baseUrl) || OPENAI_API_BASE_URL;
  return isOpenAIApiBaseUrl(baseUrl) ? OPENAI_API_BASE_URL : baseUrl;
}

type OpenAIEndpointKind = "unresolved" | "platform" | "chatgpt" | "custom" | "invalid";

const OPENAI_PLATFORM_PATHS = new Set(["/", "/v1", "/v1/"]);
const OPENAI_CHATGPT_PATHS = new Set([
  "/backend-api",
  "/backend-api/",
  "/backend-api/v1",
  "/backend-api/v1/",
  "/backend-api/codex",
  "/backend-api/codex/",
  "/backend-api/codex/v1",
  "/backend-api/codex/v1/",
  "/backend-api/codex/responses",
  "/backend-api/codex/responses/",
]);

export function classifyOpenAIBaseUrl(baseUrl: unknown): OpenAIEndpointKind {
  if (baseUrl === undefined || baseUrl === null || baseUrl === "") {
    return "unresolved";
  }
  if (typeof baseUrl !== "string") {
    return "invalid";
  }
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return "unresolved";
  }
  try {
    const url = new URL(trimmed);
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !url.hostname ||
      url.username ||
      url.password
    ) {
      return "invalid";
    }
    const rawHost = url.hostname.toLowerCase();
    const host = rawHost.endsWith(".") ? rawHost.slice(0, -1) : rawHost;
    if (host === "api.openai.com" || host === "chatgpt.com") {
      if (url.protocol !== "https:" || url.port || url.search || url.hash) {
        return "invalid";
      }
      if (host === "api.openai.com" && OPENAI_PLATFORM_PATHS.has(url.pathname)) {
        return "platform";
      }
      if (host === "chatgpt.com" && OPENAI_CHATGPT_PATHS.has(url.pathname)) {
        return "chatgpt";
      }
      return "invalid";
    }
    return "custom";
  } catch {
    return "invalid";
  }
}

export function resolveOpenAIAudioBaseUrl(baseUrl?: string): string | undefined {
  const kind = classifyOpenAIBaseUrl(baseUrl);
  return kind === "unresolved" || kind === "platform" || kind === "chatgpt"
    ? OPENAI_API_BASE_URL
    : baseUrl;
}

export function resolveOpenAICatalogBaseUrl(ctx: {
  config?: { models?: { providers?: Record<string, { baseUrl?: unknown } | undefined> } };
  env?: Readonly<Record<string, string | undefined>>;
}): string {
  const configuredProvider = Object.entries(ctx.config?.models?.providers ?? {}).find(
    ([providerId]) => normalizeLowercaseStringOrEmpty(providerId) === "openai",
  )?.[1];
  return (
    normalizeOptionalString(configuredProvider?.baseUrl) ??
    resolveOpenAIDefaultBaseUrl(ctx.env ?? process.env)
  );
}

export function resolveOpenAIDefaultBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  return normalizeOptionalString(env.OPENAI_BASE_URL) ?? OPENAI_API_BASE_URL;
}

export function isOpenAIApiBaseUrl(baseUrl?: string): boolean {
  return classifyOpenAIBaseUrl(baseUrl) === "platform";
}

export function isOpenAICodexBaseUrl(baseUrl?: string): boolean {
  return classifyOpenAIBaseUrl(baseUrl) === "chatgpt";
}

export function canonicalizeCodexResponsesBaseUrl(baseUrl?: string): string | undefined {
  return isOpenAICodexBaseUrl(baseUrl) ? OPENAI_CODEX_RESPONSES_BASE_URL : baseUrl;
}
