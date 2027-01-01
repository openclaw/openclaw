import { retryAsync, sleepWithAbort } from "@openclaw/retry";
import type { SsrFPolicy } from "./openclaw-runtime-network.js";
import { postJson } from "./post-json.js";
import type { RemoteEmbeddingRequestAuth } from "./remote-http.js";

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
      params.signal?.throwIfAborted();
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
      ...(params.signal ? { sleep: (ms: number) => sleepWithAbort(ms, params.signal) } : {}),
      shouldRetry: (err) => {
        params.signal?.throwIfAborted();
        const status = (err as { status?: number }).status;
        return status === 429 || (typeof status === "number" && status >= 500);
      },
    },
  );
}
