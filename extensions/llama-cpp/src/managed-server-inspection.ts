import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  readProviderJsonResponse,
  readProviderTextResponse,
} from "openclaw/plugin-sdk/provider-http";
import { ssrfPolicyFromHttpBaseUrlAllowedOrigin } from "openclaw/plugin-sdk/ssrf-runtime";
import { fetchConfiguredLocalOriginWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime-internal";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

async function fetchEndpoint(
  url: string,
  accept: "json" | "text",
  config?: OpenClawConfig,
  signal?: AbortSignal,
): Promise<{ ok: boolean; value?: unknown }> {
  try {
    const configuredLocalOriginBaseUrl = new URL(url).origin;
    const { response, release } = await fetchConfiguredLocalOriginWithSsrFGuard({
      url,
      configuredLocalOriginBaseUrl,
      policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(configuredLocalOriginBaseUrl),
      signal,
      timeoutMs: resolveTimeoutMs("plugin.llama-cpp.server-inspection", 2_500, config),
      auditContext: "llama-server-inspect",
    });
    try {
      if (!response.ok) {
        return { ok: false };
      }
      const value =
        accept === "json"
          ? await readProviderJsonResponse(response, "llama-server inspection")
          : await readProviderTextResponse(response, "llama-server inspection");
      return { ok: true, value };
    } finally {
      await release();
    }
  } catch {
    return { ok: false };
  }
}

function findModel(value: unknown, modelId: string) {
  const rows = asOptionalRecord(value)?.data;
  return Array.isArray(rows)
    ? rows.map(asOptionalRecord).find((row) => row?.id === modelId)
    : undefined;
}

export async function hasLlamaServerModelLoadFailed(
  origin: string,
  modelId: string,
  config?: OpenClawConfig,
  signal?: AbortSignal,
): Promise<boolean> {
  const models = await fetchEndpoint(`${origin}/models`, "json", config, signal);
  signal?.throwIfAborted();
  return asOptionalRecord(findModel(models.value, modelId)?.status)?.failed === true;
}

export async function inspectLlamaServerRuntime(params: {
  config?: OpenClawConfig;
  baseUrl: string;
  modelId: string;
  loadError?: string;
}) {
  const root = params.baseUrl.replace(/\/v1\/?$/u, "").replace(/\/+$/u, "");
  const query = `model=${encodeURIComponent(params.modelId)}&autoload=false`;
  const [health, models, props, metrics] = await Promise.all([
    fetchEndpoint(`${root}/health`, "json", params.config),
    fetchEndpoint(`${root}/models`, "json", params.config),
    fetchEndpoint(`${root}/props?${query}`, "json", params.config),
    fetchEndpoint(`${root}/metrics?${query}`, "text", params.config),
  ]);
  const propsRecord = asOptionalRecord(props.value);
  const modalities = asOptionalRecord(propsRecord?.modalities);
  const selected = findModel(models.value, params.modelId);
  const pathValue =
    typeof propsRecord?.model_path === "string"
      ? propsRecord.model_path
      : typeof selected?.path === "string"
        ? selected.path
        : undefined;
  return {
    engine: "llama.cpp" as const,
    state:
      health.ok && models.ok && props.ok && !params.loadError
        ? ("ready" as const)
        : ("failed" as const),
    backend: undefined,
    buildInfo: typeof propsRecord?.build_info === "string" ? propsRecord.build_info : undefined,
    model: { id: params.modelId, ...(pathValue ? { path: pathValue } : {}) },
    capabilities: {
      vision: modalities?.vision === true,
      draft: false,
    },
    endpoints: {
      health: health.ok ? ("ready" as const) : ("unavailable" as const),
      models: models.ok ? ("ready" as const) : ("unavailable" as const),
      props: props.ok ? ("ready" as const) : ("unavailable" as const),
      metrics: metrics.ok ? ("ready" as const) : ("unavailable" as const),
    },
    ...(params.loadError ? { loadError: params.loadError } : {}),
  };
}
