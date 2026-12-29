import { createSubsystemLogger } from "openclaw/plugin-sdk/logging-core";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import { LiveModelCatalogHttpError } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  readProviderJsonArrayFieldResponse,
  readProviderJsonResponse,
  redactProviderResponseErrorText,
} from "openclaw/plugin-sdk/provider-http";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { readResponseTextPrefix } from "openclaw/plugin-sdk/response-limit-runtime";
import { fetchWithSsrFGuard, type SsrFPolicy } from "openclaw/plugin-sdk/ssrf-runtime";
import { asPositiveSafeInteger, isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { LMSTUDIO_DEFAULT_LOAD_CONTEXT_LENGTH } from "./defaults.js";
import {
  mapLmstudioWireModels,
  resolveLmstudioListedModel,
  resolveLmstudioServerBase,
  resolveLoadedContextWindow,
  type LmstudioModelWire,
} from "./models.js";
import { buildLmstudioAuthHeaders } from "./runtime.js";

const log = createSubsystemLogger("extensions/lmstudio/models");
const LMSTUDIO_ERROR_BODY_LIMIT_BYTES = 8 * 1024;
const LMSTUDIO_INVALID_MODEL_LIST_MESSAGE = "LM Studio model list: malformed JSON response";

function redactLmstudioLoadError(value: string, headers: Record<string, string> | undefined) {
  return redactProviderResponseErrorText(
    value,
    Object.fromEntries(
      Object.entries(headers ?? {})
        .filter(([name]) => name.toLowerCase() !== "content-type")
        .map(([name, header]) => [name, header.trim()]),
    ),
  );
}

type LmstudioLoadResponse = {
  status?: string;
  instance_id?: string;
};

export class LmstudioModelLoadError extends Error {
  readonly requiredContextLength: number | undefined;

  constructor(
    readonly resolvedModelKey: string,
    readonly attemptedContextLength: number,
    smallerInstanceLoaded: boolean,
    cause: unknown,
    readonly requestedInstanceId?: string,
  ) {
    const requiredContextLength = smallerInstanceLoaded ? attemptedContextLength : undefined;
    super(
      requiredContextLength === undefined
        ? cause instanceof Error
          ? cause.message
          : String(cause)
        : `LM Studio could not load "${resolvedModelKey}" with ${requiredContextLength} context tokens. Wait for loading to finish in LM Studio, then retry, or lower the model's contextTokens.`,
      { cause },
    );
    this.requiredContextLength = requiredContextLength;
  }
}

async function fetchLmstudioEndpoint(params: {
  url: string;
  init?: RequestInit;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  ssrfPolicy?: SsrFPolicy;
  auditContext: string;
  signal?: AbortSignal;
}): Promise<{ response: Response; release: () => Promise<void> }> {
  params.signal?.throwIfAborted();
  const timeoutMs = resolveTimerTimeoutMs(params.timeoutMs, 1);
  let response: Response;
  let release: () => Promise<void>;
  if (params.ssrfPolicy) {
    const guarded = await fetchWithSsrFGuard({
      url: params.url,
      init: params.init,
      timeoutMs,
      signal: params.signal,
      fetchImpl: params.fetchImpl,
      policy: params.ssrfPolicy,
      auditContext: params.auditContext,
    });
    response = guarded.response;
    release = guarded.release;
  } else {
    const fetchFn = params.fetchImpl ?? fetch;
    response = await fetchFn(params.url, {
      ...params.init,
      signal: params.signal
        ? AbortSignal.any([params.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
    });
    release = async () => undefined;
  }
  return {
    response,
    release: async () => {
      if (!response.bodyUsed) {
        void response.body?.cancel().catch(() => undefined);
      }
      await release();
    },
  };
}

export async function fetchLmstudioModels(params: {
  config?: OpenClawConfig;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<{
  reachable: boolean;
  status?: number;
  models: LmstudioModelWire[];
  invalidModelList?: boolean;
  error?: unknown;
}> {
  const baseUrl = resolveLmstudioServerBase(params.baseUrl);
  const timeoutMs =
    params.timeoutMs ?? resolveTimeoutMs("plugin.lmstudio.model-discovery", 5000, params.config);
  try {
    const { response, release } = await fetchLmstudioEndpoint({
      url: `${baseUrl}/api/v1/models`,
      init: {
        headers: buildLmstudioAuthHeaders({
          apiKey: params.apiKey,
          headers: params.headers,
        }),
      },
      timeoutMs,
      signal: params.signal,
      fetchImpl: params.fetchImpl,
      ssrfPolicy: params.ssrfPolicy,
      auditContext: "lmstudio-model-discovery",
    });
    try {
      if (!response.ok) {
        return {
          reachable: true,
          status: response.status,
          models: [],
        };
      }
      const models = await readProviderJsonArrayFieldResponse(
        response,
        "LM Studio model list",
        "models",
      );
      const validModels = models.filter(
        (row): row is Record<string, unknown> =>
          isRecord(row) &&
          typeof row.key === "string" &&
          row.key.trim().length > 0 &&
          (row.display_name == null || typeof row.display_name === "string") &&
          (row.loaded_instances == null || Array.isArray(row.loaded_instances)),
      );
      if (models.length > 0 && validModels.length === 0) {
        throw new Error(LMSTUDIO_INVALID_MODEL_LIST_MESSAGE);
      }
      return {
        reachable: true,
        status: response.status,
        models: validModels,
      };
    } catch (error) {
      if (!(error instanceof Error) || error.message !== LMSTUDIO_INVALID_MODEL_LIST_MESSAGE) {
        throw error;
      }
      return {
        reachable: true,
        status: response.status,
        models: [],
        invalidModelList: true,
        error,
      };
    } finally {
      await release();
    }
  } catch (error) {
    return {
      reachable: false,
      models: [],
      error,
    };
  }
}

export async function discoverLmstudioModels(params: {
  config?: OpenClawConfig;
  signal?: AbortSignal;
  onListedModels?: (models: LmstudioModelWire[]) => void;
  modelKey?: string;
  baseUrl: string;
  apiKey: string;
  headers?: Record<string, string>;
  quiet: boolean;
  discoveryMode?: "strict";
  fetchImpl?: typeof fetch;
}): Promise<ModelDefinitionConfig[]> {
  const fetched = await fetchLmstudioModels({
    config: params.config,
    signal: params.signal,
    baseUrl: params.baseUrl,
    apiKey: params.apiKey,
    headers: params.headers,
    fetchImpl: params.fetchImpl,
  });
  const quiet = params.quiet;
  if (
    !fetched.reachable ||
    fetched.invalidModelList ||
    (fetched.status !== undefined && fetched.status >= 400)
  ) {
    const error =
      fetched.status === undefined || fetched.invalidModelList
        ? fetched.error
        : new LiveModelCatalogHttpError("lmstudio", fetched.status);
    if (params.discoveryMode === "strict") {
      throw error;
    }
    if (!quiet) {
      log.debug(`Failed to discover LM Studio models: ${String(error)}`);
    }
    return [];
  }

  params.onListedModels?.(fetched.models);
  if (params.modelKey !== undefined) {
    const match = resolveLmstudioListedModel({
      modelKey: params.modelKey,
      models: fetched.models.filter((row) => row.type === "llm"),
    });
    if (!match) {
      return [];
    }
    // Keep the requested wire ID and isolate its context. A sibling may
    // be loaded with a much larger window than this instance can consume.
    return mapLmstudioWireModels(
      [
        {
          ...match.model,
          key: params.modelKey,
          loaded_instances: match.instance ? [match.instance] : match.model.loaded_instances,
        },
      ],
      "runtime",
    );
  }
  return mapLmstudioWireModels(fetched.models, "runtime");
}

type LmstudioModelLoadParams = {
  config?: OpenClawConfig;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  modelKey: string;
  preferredInstanceId?: string;
  requestedContextLength?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
};

export type LmstudioPreparedModel = {
  modelKey: string;
  contextLength: number;
  instanceId?: string;
  // Distinct from the instance chosen to satisfy the requested context.
  requestedInstanceId?: string;
};

export function resolveLmstudioModelLoadTimeoutMs(config?: OpenClawConfig): number {
  return resolveTimeoutMs("plugin.lmstudio.model-load", 120_000, config);
}

export async function ensureLmstudioModelLoaded(params: LmstudioModelLoadParams): Promise<string> {
  return (await prepareLmstudioModelForInference(params)).modelKey;
}

export async function prepareLmstudioModelForInference(
  params: LmstudioModelLoadParams,
  modelType?: LmstudioModelWire["type"],
): Promise<LmstudioPreparedModel> {
  const modelKey = params.modelKey.trim();
  if (!modelKey) {
    throw new Error("LM Studio model key is required");
  }

  const timeoutMs = params.timeoutMs ?? resolveLmstudioModelLoadTimeoutMs(params.config);
  const baseUrl = resolveLmstudioServerBase(params.baseUrl);
  const preflight = await fetchLmstudioModels({
    baseUrl,
    apiKey: params.apiKey,
    headers: params.headers,
    ssrfPolicy: params.ssrfPolicy,
    timeoutMs,
    signal: params.signal,
    fetchImpl: params.fetchImpl,
  });
  params.signal?.throwIfAborted();
  if (!preflight.reachable || preflight.invalidModelList) {
    throw new Error(`LM Studio model discovery failed: ${String(preflight.error)}`);
  }
  if (preflight.status !== undefined && preflight.status >= 400) {
    throw new Error(`LM Studio model discovery failed (${preflight.status})`);
  }
  const match = resolveLmstudioListedModel({
    modelKey,
    models: preflight.models,
    modelType,
  });
  const requestedInstanceId = match?.instance?.id?.trim();
  const matchingModel = match?.model;
  const canonicalModelKey = matchingModel?.key?.trim() ?? modelKey;
  const loadedContextWindow = matchingModel ? resolveLoadedContextWindow(matchingModel) : null;
  const advertisedContextLimit = asPositiveSafeInteger(matchingModel?.max_context_length) ?? null;
  const requestedContextLength = asPositiveSafeInteger(params.requestedContextLength) ?? null;
  const contextLengthForLoad =
    advertisedContextLimit === null
      ? (requestedContextLength ?? LMSTUDIO_DEFAULT_LOAD_CONTEXT_LENGTH)
      : Math.min(
          requestedContextLength ?? LMSTUDIO_DEFAULT_LOAD_CONTEXT_LENGTH,
          advertisedContextLimit,
        );
  if (loadedContextWindow !== null && loadedContextWindow >= contextLengthForLoad) {
    const instances = Array.isArray(matchingModel?.loaded_instances)
      ? matchingModel.loaded_instances
      : [];
    const preferred = params.preferredInstanceId ?? requestedInstanceId;
    let instanceId: string | undefined;
    for (const instance of instances) {
      const id = typeof instance?.id === "string" ? instance.id.trim() : "";
      if (
        !id ||
        (asPositiveSafeInteger(instance?.config?.context_length) ?? 0) < contextLengthForLoad
      ) {
        continue;
      }
      if (!preferred || id === preferred) {
        instanceId = id;
        break;
      }
      instanceId ??= id;
    }
    return {
      modelKey: canonicalModelKey,
      requestedInstanceId,
      contextLength: contextLengthForLoad,
      instanceId,
    };
  }

  try {
    const requestHeaders = buildLmstudioAuthHeaders({
      apiKey: params.apiKey,
      headers: params.headers,
      json: true,
    });
    const { response, release } = await fetchLmstudioEndpoint({
      url: `${baseUrl}/api/v1/models/load`,
      init: {
        method: "POST",
        headers: requestHeaders,
        body: JSON.stringify({
          model: canonicalModelKey,
          context_length: contextLengthForLoad,
        }),
      },
      timeoutMs,
      signal: params.signal,
      fetchImpl: params.fetchImpl,
      ssrfPolicy: params.ssrfPolicy,
      auditContext: "lmstudio-model-load",
    });
    try {
      if (!response.ok) {
        const bodyRead = await readResponseTextPrefix(response, LMSTUDIO_ERROR_BODY_LIMIT_BYTES, {
          chunkTimeoutMs: resolveTimeoutMs(
            "plugin.lmstudio.load-error-chunk",
            10_000,
            params.config,
          ),
          signal: params.signal,
        });
        const detail = bodyRead.truncated
          ? ""
          : redactLmstudioLoadError(bodyRead.text, requestHeaders);
        throw new Error(
          `LM Studio model load failed (${response.status})${detail ? `: ${detail}` : ""}`,
        );
      }
      const payload = await readProviderJsonResponse<LmstudioLoadResponse>(
        response,
        "LM Studio model load",
      );
      if (typeof payload.status === "string" && payload.status.toLowerCase() !== "loaded") {
        const status = redactLmstudioLoadError(payload.status, requestHeaders);
        throw new Error(`LM Studio model load returned unexpected status: ${status}`);
      }
      return {
        modelKey: canonicalModelKey,
        requestedInstanceId,
        contextLength: contextLengthForLoad,
        instanceId:
          typeof payload.instance_id === "string"
            ? payload.instance_id.trim() || undefined
            : undefined,
      };
    } finally {
      await release();
    }
  } catch (error) {
    throw new LmstudioModelLoadError(
      canonicalModelKey,
      contextLengthForLoad,
      loadedContextWindow !== null,
      error,
      requestedInstanceId,
    );
  }
}
