import type { Model } from "@openclaw/llm-core";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import type { AiTransportHost } from "../host.js";
import { buildGuardedModelFetch, buildManagedModelFetch } from "./host-policy.js";
import { createBoundedOpenAIResponsesCompactionFetch } from "./openai-responses-compaction-window.js";
import type { ResponsesRequestLifecycle } from "./openai-responses-request-lifecycle.js";

export function formatResponsesJsonSseData(data: string): string {
  const snapshot = safeParseJsonRecord(data);
  // The SDK throws on a top-level error before the Responses parser can see completed output.
  return snapshot?.object === "response" &&
    snapshot.type === undefined &&
    snapshot.status === "failed" &&
    snapshot.error
    ? `{"type":"response.failed","response":${data}}`
    : data;
}

export function buildManagedResponsesFetch(model: Model, host: AiTransportHost) {
  return buildManagedModelFetch(model, host, { formatJsonSseData: formatResponsesJsonSseData });
}

function withDefaultResponsesStreamEncoding(
  fetch: typeof globalThis.fetch,
): typeof globalThis.fetch {
  return (input, init) => {
    // Apply the SSE default after the SDK merges environment and caller headers.
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (headers.has("accept-encoding")) {
      return fetch(input, init);
    }
    // Some compatible endpoints truncate compressed streams before the terminal event.
    headers.set("accept-encoding", "identity");
    return fetch(input, { ...init, headers });
  };
}

/** Preserve the existing fetch policy while binding explicit continuation dispatch to its signal. */
export function createResponsesRequestFetch(
  model: Model,
  options: {
    compact: boolean;
    stream?: boolean;
    lifecycle?: ResponsesRequestLifecycle;
    onSseComment?: () => void;
  },
): typeof globalThis.fetch {
  const lifecycle = options.lifecycle;
  if (lifecycle && options.compact) {
    throw new Error(
      "Provider review continuation cannot replace its reviewed input with compaction",
    );
  }
  const fetch = buildGuardedModelFetch(model, undefined, {
    formatJsonSseData: formatResponsesJsonSseData,
    onSseComment: options.stream && !options.compact ? options.onSseComment : undefined,
  });
  const dispatchFetch = options.compact
    ? createBoundedOpenAIResponsesCompactionFetch(fetch)
    : options.stream
      ? withDefaultResponsesStreamEncoding(fetch)
      : fetch;
  if (lifecycle) {
    return async (input, init) => {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      await lifecycle.beforeDispatch(signal ?? undefined);
      signal?.throwIfAborted();
      lifecycle.assertCurrent();
      return dispatchFetch(input, init);
    };
  }
  return dispatchFetch;
}
