import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolvePluginConfigObject } from "openclaw/plugin-sdk/plugin-config-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { findNormalizedProviderKey } from "openclaw/plugin-sdk/provider-model-metadata";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { OLLAMA_DEFAULT_API_KEY, OLLAMA_DEFAULT_BASE_URL } from "./defaults.js";
import { hasExplicitRemoteOllamaApiProvider, type OllamaPluginConfig } from "./discovery-shared.js";
import { normalizeModelRef } from "./model-ref.js";
import { readProviderBaseUrl } from "./provider-base-url.js";
import { isOllamaCloudModel, resolveOllamaApiBase } from "./provider-models.js";

const OLLAMA_PULL_START_METHOD = "ollama.pull.start";
const OLLAMA_PULL_CANCEL_METHOD = "ollama.pull.cancel";
const OLLAMA_PULL_SEARCH_METHOD = "ollama.pull.search";
const OLLAMA_PULL_PROGRESS_EVENT = "plugin.ollama.pull.progress";

const PULL_SERVERS = {
  llmman: {
    label: "llmman",
    defaultBaseUrl: "http://127.0.0.1:17434/v1",
    cancelsServerWork: false,
  },
  ollama: { label: "Ollama", defaultBaseUrl: OLLAMA_DEFAULT_BASE_URL, cancelsServerWork: true },
} as const;

type PullProvider = keyof typeof PULL_SERVERS;

const MAX_SEARCH_QUERY_LENGTH = 200;
const PROGRESS_INTERVAL_MS = 200;

function isPullProvider(value: unknown): value is PullProvider {
  return typeof value === "string" && Object.hasOwn(PULL_SERVERS, value);
}

function invalid(message: string) {
  return { code: "INVALID_REQUEST", message } as const;
}

function resolvePullBaseUrl(config: OpenClawConfig, provider: PullProvider): string {
  const providers = config.models?.providers;
  const configured = readProviderBaseUrl(
    providers?.[findNormalizedProviderKey(providers, provider) ?? provider],
  );
  return resolveOllamaApiBase(configured ?? PULL_SERVERS[provider].defaultBaseUrl);
}

function canConnectLocalOllama(config: OpenClawConfig) {
  const providers = config.models?.providers;
  const key = findNormalizedProviderKey(providers, "ollama");
  const existing = providers?.ollama;
  const plugin: OllamaPluginConfig = resolvePluginConfigObject(config, "ollama") ?? {};
  return (
    config.models?.mode !== "replace" &&
    plugin.discovery?.enabled !== false &&
    (!key || key === "ollama") &&
    resolveOllamaApiBase(readProviderBaseUrl(existing)) === OLLAMA_DEFAULT_BASE_URL &&
    (!existing?.api || existing.api === "ollama") &&
    !existing?.auth &&
    existing?.apiKey === undefined &&
    !existing?.models?.length &&
    !hasExplicitRemoteOllamaApiProvider(providers)
  );
}

async function connectLocalOllama(api: OpenClawPluginApi) {
  try {
    await api.runtime.config.mutateConfigFile({
      afterWrite: { mode: "auto" },
      mutate(draft) {
        if (!canConnectLocalOllama(draft)) {
          return;
        }
        draft.models ??= {};
        draft.models.providers ??= {};
        draft.models.providers.ollama ??= {
          baseUrl: OLLAMA_DEFAULT_BASE_URL,
          models: [],
        };
        draft.models.providers.ollama.api ??= "ollama";
        draft.models.providers.ollama.apiKey = OLLAMA_DEFAULT_API_KEY;
      },
    });
  } catch (error) {
    api.logger.warn(
      `Ollama download completed, but saving the connection failed: ${formatErrorMessage(error)}`,
    );
  }
}

export function registerOllamaPullGatewayMethods(api: OpenClawPluginApi) {
  const active = new Map<string, { controller: AbortController; connId: string | undefined }>();

  api.registerGatewayMethod(
    OLLAMA_PULL_START_METHOD,
    async ({ params, client, context, signal, respond }) => {
      if (
        !isRecord(params) ||
        Object.keys(params).some((key) => key !== "pullId" && key !== "provider" && key !== "model")
      ) {
        respond(false, undefined, invalid("Send pullId, provider and model."));
        return undefined;
      }
      const pullId = typeof params.pullId === "string" ? params.pullId : "";
      const model = normalizeModelRef(params.model);
      const provider = params.provider;
      if (!pullId || pullId.length > 128) {
        respond(false, undefined, invalid("pullId must be a non-empty string."));
        return undefined;
      }
      if (!isPullProvider(provider)) {
        respond(false, undefined, invalid("provider must be llmman or ollama."));
        return undefined;
      }
      if (!model) {
        respond(false, undefined, invalid("Enter a model reference without spaces."));
        return undefined;
      }
      if (active.has(pullId)) {
        respond(false, undefined, invalid("This pull is already running."));
        return undefined;
      }
      const server = PULL_SERVERS[provider];
      const config = context.getRuntimeConfig();
      const baseUrl = resolvePullBaseUrl(config, provider);

      const connId = client?.connId;
      const controller = new AbortController();
      const pullSignal = AbortSignal.any(
        [controller.signal, signal, client?.connectionSignal].filter(
          (candidate) => candidate !== undefined,
        ),
      );
      active.set(pullId, { controller, connId });
      const connIds = connId ? new Set([connId]) : undefined;
      let lastSentAt = 0;
      let lastStatus: string | undefined;
      try {
        const { pullOllamaModelCore } = await import("./setup-pull.js");
        const result = await pullOllamaModelCore({
          baseUrl,
          config,
          modelName: model,
          requestStream: true,
          serverLabel: server.label,
          auditContext: "ollama-pull.gateway",
          signal: pullSignal,
          onProgress: (progress) => {
            const now = Date.now();
            const done = progress.total !== undefined && progress.completed === progress.total;
            if (
              !connIds ||
              (progress.status === lastStatus &&
                !progress.notice &&
                !done &&
                now - lastSentAt < PROGRESS_INTERVAL_MS)
            ) {
              return;
            }
            lastSentAt = now;
            lastStatus = progress.status ?? lastStatus;
            context.broadcastToConnIds(
              OLLAMA_PULL_PROGRESS_EVENT,
              { pullId, ...progress },
              connIds,
            );
          },
        });
        if (result.ok) {
          if (
            provider === "ollama" &&
            !isOllamaCloudModel(model) &&
            canConnectLocalOllama(config)
          ) {
            await connectLocalOllama(api);
          }
          return { outcome: "succeeded" as const, provider, model };
        }
        if (pullSignal.aborted) {
          return {
            outcome: server.cancelsServerWork ? ("cancelled" as const) : ("detached" as const),
            provider,
            model,
          };
        }
        return { outcome: "failed" as const, provider, model, message: result.message };
      } finally {
        active.delete(pullId);
      }
    },
    { scope: "operator.admin" },
  );

  api.registerGatewayMethod(
    OLLAMA_PULL_CANCEL_METHOD,
    ({ params, client }) => {
      const pullId = isRecord(params) && typeof params.pullId === "string" ? params.pullId : "";
      const entry = active.get(pullId);
      if (!entry || entry.connId !== client?.connId) {
        return { cancelled: false };
      }
      entry.controller.abort();
      return { cancelled: true };
    },
    { scope: "operator.admin" },
  );

  api.registerGatewayMethod(
    OLLAMA_PULL_SEARCH_METHOD,
    async ({ params, client, context, signal, respond }) => {
      if (
        !isRecord(params) ||
        Object.keys(params).some((key) => key !== "provider" && key !== "query")
      ) {
        respond(false, undefined, invalid("Send provider and query."));
        return undefined;
      }
      if (params.provider !== "llmman") {
        respond(false, undefined, invalid("search is only available for llmman"));
        return undefined;
      }
      const query = typeof params.query === "string" ? params.query.trim() : "";
      if (!query || query.length > MAX_SEARCH_QUERY_LENGTH || /\p{Cc}/u.test(query)) {
        respond(
          false,
          undefined,
          invalid(
            `query must be text of at most ${MAX_SEARCH_QUERY_LENGTH} characters without control characters.`,
          ),
        );
        return undefined;
      }
      const { searchLlmmanModels } = await import("./pull-search.js");
      const config = context.getRuntimeConfig();
      const result = await searchLlmmanModels({
        config,
        baseUrl: resolvePullBaseUrl(config, "llmman"),
        query,
        signal: AbortSignal.any(
          [signal, client?.connectionSignal].filter((candidate) => candidate !== undefined),
        ),
      });
      if (!result.ok) {
        respond(false, undefined, { code: "UNAVAILABLE", message: result.message });
        return undefined;
      }
      return { models: result.models };
    },
    { scope: "operator.admin" },
  );
}
