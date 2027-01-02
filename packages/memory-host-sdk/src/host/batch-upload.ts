import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { buildBatchHeaders, type BatchHttpClientConfig } from "./batch-utils.js";
import { resolveEmbeddingEndpointUrl } from "./embeddings-remote-client.js";
import { formatErrorMessage } from "./error-utils.js";
import { createProviderHttpError } from "./openclaw-runtime-network.js";
import { withRemoteHttpResponse } from "./remote-http.js";
import {
  readMemoryHostResponseTextSnippet,
  readResponseJsonWithLimit,
} from "./response-snippet.js";

export async function uploadBatchJsonlFile(params: {
  client: BatchHttpClientConfig;
  requests: unknown[];
  errorPrefix: string;
  maxResponseBytes?: number;
  signal?: AbortSignal;
}): Promise<string> {
  const jsonl = params.requests.map((request) => JSON.stringify(request)).join("\n");
  const form = new FormData();
  form.append("purpose", "batch");
  form.append(
    "file",
    new Blob([jsonl], { type: "application/jsonl" }),
    `memory-embeddings.${sha256Hex(String(Date.now()))}.jsonl`,
  );

  const filePayload = await withRemoteHttpResponse({
    url: resolveEmbeddingEndpointUrl(params.client.baseUrl ?? "", "files"),
    ssrfPolicy: params.client.ssrfPolicy,
    fetchImpl: params.client.fetchImpl,
    resolveRequestHeaders: params.client.resolveRequestHeaders,
    signal: params.signal,
    init: {
      method: "POST",
      headers: buildBatchHeaders(params.client, { json: false }),
      body: form,
    },
    onResponse: async (fileRes, requestHeaders) => {
      if (!fileRes.ok) {
        if (params.client.resolveRequestHeaders) {
          throw await createProviderHttpError(fileRes, params.errorPrefix, {
            requestHeaders,
            signal: params.signal,
          });
        }
        const text = await readMemoryHostResponseTextSnippet(fileRes, { signal: params.signal });
        throw new Error(`${params.errorPrefix}: ${fileRes.status} ${formatErrorMessage(text)}`);
      }
      return readResponseJsonWithLimit(fileRes, {
        errorPrefix: params.errorPrefix,
        maxBytes: params.maxResponseBytes,
        signal: params.signal,
      });
    },
  });
  const fileId = asOptionalRecord(filePayload)?.id;
  if (typeof fileId !== "string" || !fileId) {
    throw new Error(`${params.errorPrefix}: missing file id`);
  }
  return fileId;
}
