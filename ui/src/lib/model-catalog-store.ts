import type { GatewayProtocolRequestOptions } from "@openclaw/gateway-client/browser";
import { racePromiseWithAbortSignal, sleepWithAbort } from "@openclaw/retry";
import type {
  ModelsListParams,
  ModelsSnapshotEvent,
} from "../../../packages/gateway-protocol/src/index.js";
import type { ModelCatalogResult } from "../api/types.ts";
import type { ApplicationGateway } from "../app/context.ts";
import { t } from "../i18n/index.ts";
import { registerModelControlsEnglish } from "../i18n/locales/en-model-controls.ts";
import {
  isAgentDatabaseInspectionPendingError,
  resolveGatewayReadRetryDelayMs,
} from "./gateway-availability.ts";
import {
  invalidateModelCatalogCache,
  peekModelCatalogByKey,
  isModelCatalogRetired,
  beginModelCatalogRead,
  getModelCatalogCache,
  modelCatalogCache,
  modelCatalogEventInvalidation,
  modelCatalogKey,
  modelCatalogParams,
  publishModelCatalogResult,
  type ModelCatalogReadScope,
  type ModelCatalogInvalidation,
  type ModelCatalogClient,
  type ModelCatalogRequest,
} from "./model-catalog-cache.ts";
import { subscribeToSharedRequest } from "./shared-request-subscription.ts";

registerModelControlsEnglish();

export type ChatModelCatalogState = {
  hasSnapshot: boolean;
  initialized?: boolean;
  retired?: boolean;
  modelSelectionPolicy?: ModelCatalogResult["modelSelectionPolicy"];
  refreshFailed?: boolean;
  pendingProviders?: readonly string[];
  status: "idle" | "loading" | "ready" | "error" | "offline";
};

export type ModelCatalogPresentation = ModelCatalogResult & {
  hasSnapshot: boolean;
  retired: boolean;
};

/** Settings readers share the catalog's accepted display receipt and retirement boundary. */
export function readModelCatalog(
  client: ModelCatalogClient | null | undefined,
  scope: ModelCatalogReadScope | null | undefined,
): ModelCatalogPresentation {
  const catalog =
    client && scope ? peekModelCatalog(client, scope, { allowStale: true }) : undefined;
  return {
    ...catalog,
    models: catalog?.models ?? [],
    hasSnapshot: catalog !== undefined,
    retired: client && scope ? isModelCatalogRetired(client, scope) : false,
  };
}

export function readAgentModelCatalog(
  client: ModelCatalogClient | null | undefined,
  agentId: string | null | undefined,
): ModelCatalogPresentation {
  return readModelCatalog(client, agentId ? { agentId } : null);
}

export { subscribeModelCatalogCache } from "./model-catalog-cache.ts";

export function resolveModelCatalogState(
  result: Pick<ModelCatalogResult, "models" | "refreshFailed" | "modelSelectionPolicy"> &
    Pick<ChatModelCatalogState, "pendingProviders">,
  {
    connected = true,
    loading = false,
    error = null,
    retired = false,
    initialized = true,
  }: {
    connected?: boolean;
    loading?: boolean;
    error?: string | null;
    retired?: boolean;
    initialized?: boolean;
  } = {},
): ChatModelCatalogState {
  return {
    hasSnapshot: initialized && !retired && (result.models.length > 0 || (!loading && !error)),
    initialized,
    retired,
    modelSelectionPolicy: result.modelSelectionPolicy,
    refreshFailed: result.refreshFailed,
    pendingProviders: result.pendingProviders,
    status: !connected
      ? "offline"
      : error
        ? "error"
        : loading
          ? "loading"
          : initialized
            ? "ready"
            : "idle",
  };
}

/** A failed listing with no last-good rows leaves pickers without a choice. */
export function modelCatalogUnavailableError(result: ModelCatalogResult): string | null {
  return result.refreshFailed && !result.models.length
    ? t("chat.modelControls.modelsUnavailable")
    : null;
}

/** A synchronous display read; the Gateway remains the authority for sending and mutations. */
export function peekModelCatalog(
  client: ModelCatalogClient,
  options: ModelsListParams,
  { allowStale = false }: { allowStale?: boolean } = {},
): ModelCatalogResult | undefined {
  return peekModelCatalogByKey(client, modelCatalogKey(modelCatalogParams(options)), allowStale);
}

/** Cache exact Gateway projections; concurrent readers share deadline and refresh intent. */
export async function loadModelCatalog(
  client: ModelCatalogClient,
  options: ModelsListParams & Pick<GatewayProtocolRequestOptions, "signal" | "timeoutMs">,
): Promise<ModelCatalogResult> {
  const { signal, timeoutMs, ...requestOptions } = options;
  signal?.throwIfAborted();
  const params = modelCatalogParams(requestOptions);
  const key = modelCatalogKey(params);
  if (!params.refresh) {
    const snapshot = modelCatalogCache.get(client)?.snapshot;
    if (snapshot && (timeoutMs == null || timeoutMs >= 1_000) && snapshot.matches(params, key)) {
      // Short URLs acquire their scope from publication; the lookup below still
      // requires the exact projection before reusing its result.
      await racePromiseWithAbortSignal(snapshot.promise, signal, (aborted) => aborted.reason);
      signal?.throwIfAborted();
      if (modelCatalogCache.get(client) !== snapshot.cache) {
        throw new DOMException("Model catalog connection retired", "AbortError");
      }
    }
    const result = peekModelCatalogByKey(client, key);
    if (result) {
      return result;
    }
  }
  const cache = getModelCatalogCache(client);
  for (const existing of cache.requests.get(key) ?? []) {
    if (
      !existing.retired &&
      !existing.controller.signal.aborted &&
      existing.timeoutMs === timeoutMs &&
      (existing.scope.refresh === true) === (params.refresh === true)
    ) {
      return await subscribeToSharedRequest(existing, {}, signal);
    }
  }
  if (params.refresh) {
    invalidateModelCatalogCache(client);
  }
  const requests = cache.requests.get(key) ?? new Set<ModelCatalogRequest>();
  cache.requests.set(key, requests);
  const controller = new AbortController();
  const pending: ModelCatalogRequest = {
    scope: params,
    timeoutMs,
    retired: false,
    statusChanged: false,
    controller,
    ...Promise.withResolvers<ModelCatalogResult>(),
    subscribers: new Set(),
  };
  requests.add(pending);
  const subscription = subscribeToSharedRequest(pending, {}, signal);
  const read = beginModelCatalogRead(client, params, controller.signal);
  const request = async () => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await (timeoutMs === undefined
          ? client.request<ModelCatalogResult>("models.list", params)
          : client.request<ModelCatalogResult>("models.list", params, {
              timeoutMs,
              signal: controller.signal,
            }));
      } catch (error) {
        if (!isAgentDatabaseInspectionPendingError(error)) {
          throw error;
        }
        // Agent preparation can take minutes after an ordinary Gateway restart.
        await sleepWithAbort(resolveGatewayReadRetryDelayMs(error, attempt), controller.signal);
      }
    }
  };
  const settle = (complete: () => void) => {
    if (
      pending.retired &&
      !params.refresh &&
      pending.subscribers.size &&
      !controller.signal.aborted
    ) {
      void loadModelCatalog(client, { ...params, timeoutMs, signal: controller.signal }).then(
        pending.resolve,
        pending.reject,
      );
    } else {
      complete();
    }
  };
  void request()
    .then(
      (result) =>
        settle(() => {
          if (!pending.retired) {
            publishModelCatalogResult(
              read,
              params,
              result,
              !params.refresh && pending.statusChanged,
            );
          }
          pending.resolve(result);
        }),
      (error: unknown) => settle(() => pending.reject(error)),
    )
    .catch(pending.reject)
    .finally(() => {
      requests.delete(pending);
      if (requests.size === 0 && cache.requests.get(key) === requests) {
        cache.requests.delete(key);
      }
    });
  return await subscription;
}

export function subscribeModelCatalogChanges(
  gateway: ApplicationGateway,
  listener: (invalidation: ModelCatalogInvalidation) => void,
  scope?: ModelCatalogReadScope,
): () => void {
  return gateway.subscribeEvents((event) => {
    const invalidation = modelCatalogEventInvalidation(event, scope);
    if (invalidation) {
      listener(invalidation);
    } else if (event.event === "models.snapshot" && scope) {
      // SAFETY: The authenticated connect dispatcher emits this as ModelsSnapshotEvent.
      const publication = event.payload as ModelsSnapshotEvent;
      if (
        modelCatalogKey(modelCatalogParams(scope)) ===
        modelCatalogKey(modelCatalogParams(publication.scope))
      ) {
        listener("refresh");
      }
    }
  });
}
