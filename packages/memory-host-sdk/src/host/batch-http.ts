import { retryAsync } from "@openclaw/retry";
import { buildBatchHeaders, type BatchHttpClientConfig } from "./batch-utils.js";
import { resolveEmbeddingEndpointUrl } from "./embeddings-remote-client.js";
import { createProviderHttpError, type SsrFPolicy } from "./openclaw-runtime-network.js";
import { postJson } from "./post-json.js";
import { withRemoteHttpResponse, type RemoteEmbeddingRequestAuth } from "./remote-http.js";

/** GET a guarded embedding batch resource, throwing ProviderHttpError on non-OK responses. */
export async function fetchEmbeddingBatchResource<T>(params: {
  client: BatchHttpClientConfig & { baseUrl: string };
  path: string;
  label: string;
  signal?: AbortSignal;
  parse: (res: Response) => Promise<T>;
}): Promise<T> {
  return await withRemoteHttpResponse({
    url: resolveEmbeddingEndpointUrl(params.client.baseUrl, params.path),
    ssrfPolicy: params.client.ssrfPolicy,
    fetchImpl: params.client.fetchImpl,
    resolveRequestHeaders: params.client.resolveRequestHeaders,
    signal: params.signal,
    init: { headers: buildBatchHeaders(params.client, { json: true }) },
    onResponse: async (res, requestHeaders) => {
      if (!res.ok) {
        throw await createProviderHttpError(res, params.label, {
          requestHeaders,
          signal: params.signal,
        });
      }
      return await params.parse(res);
    },
  });
}

export async function postJsonWithRetry<T>(params: {
  url: string;
  headers: Record<string, string>;
  ssrfPolicy?: SsrFPolicy;
  fetchImpl?: typeof fetch;
  resolveRequestHeaders?: RemoteEmbeddingRequestAuth;
  retryImpl?: typeof retryAsync;
  signal?: AbortSignal;
  body: unknown;
  errorPrefix: string;
}): Promise<T> {
  const retry = params.retryImpl ?? retryAsync;
  return await retry(
    async () => {
      return await postJson<T>({
        ...params,
        parse: async (payload) => payload as T,
      });
    },
    {
      attempts: 3,
      minDelayMs: 300,
      maxDelayMs: 2000,
      jitter: 0.2,
      shouldRetry: (err) => {
        const status = (err as { status?: number }).status;
        return status === 429 || (typeof status === "number" && status >= 500);
      },
    },
  );
}
