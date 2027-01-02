import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveMergedModelProviderConfig } from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeResolvedSecretInputString } from "../config/types.secrets.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";

export function canUseSpeechModelApiKey(params: {
  cfg?: OpenClawConfig;
  provider: string;
  baseUrl: string;
  defaultBaseUrl?: string;
  normalizeBaseUrl?: (baseUrl: string) => string | undefined;
}): boolean {
  const modelBaseUrl =
    normalizeOptionalString(
      resolveMergedModelProviderConfig(params.cfg, params.provider)?.baseUrl,
    ) ?? params.defaultBaseUrl;
  if (!modelBaseUrl) {
    return false;
  }
  const normalize = (value: string) =>
    new URL(params.normalizeBaseUrl ? (params.normalizeBaseUrl(value) ?? "") : value).href.replace(
      /\/+$/u,
      "",
    );
  try {
    return normalize(params.baseUrl) === normalize(modelBaseUrl);
  } catch {
    return false;
  }
}

export async function resolveSpeechModelApiKey(params: {
  cfg?: OpenClawConfig;
  provider: string;
  agentDir?: string;
  baseUrl: string;
  modelBaseUrl: string;
}): Promise<string | undefined> {
  const apiKey = normalizeResolvedSecretInputString({
    value: params.cfg?.models?.providers?.[params.provider]?.apiKey,
    path: `${appendConfigPathSegment("models.providers", params.provider)}.apiKey`,
  });
  if (!apiKey) {
    return undefined;
  }
  try {
    if (
      params.cfg?.models?.providers?.[params.provider]?.auth === "none" ||
      new URL(params.baseUrl).href !== new URL(params.modelBaseUrl).href
    ) {
      return apiKey;
    }
    const { resolveProviderConfigSecretInput } =
      await import("../agents/model-auth-provider-config.js");
    if (resolveProviderConfigSecretInput(params.cfg, params.provider).ref) {
      return apiKey;
    }
    const { resolveDefaultAgentDir } = await import("../agents/agent-scope-config.js");
    const agentDir =
      params.agentDir?.trim() || (params.cfg ? resolveDefaultAgentDir(params.cfg) : undefined);
    const { resolveProviderEntryApiKeyAuth, resolveScopedAuthProfileStoreAsync } =
      await import("../agents/model-auth-provider.js");
    const auth = await resolveProviderEntryApiKeyAuth({
      ...params,
      agentDir,
      store: await resolveScopedAuthProfileStoreAsync({ ...params, agentDir }),
    });
    if (auth?.apiKey) {
      registerSecretValueForRedaction(auth.apiKey);
      return auth.apiKey;
    }
  } catch {}
  return apiKey;
}
