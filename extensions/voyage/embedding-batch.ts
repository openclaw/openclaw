import { voyageEmbeddingRequestFields } from "openclaw/plugin-sdk/embedding-native-runtime";
import {
  buildBatchHeaders,
  buildEmbeddingBatchGroupOptions,
  EMBEDDING_BATCH_ENDPOINT,
  fetchEmbeddingBatchResource,
  postJsonWithRetry,
  readEmbeddingBatchErrorFile,
  resolveEmbeddingEndpointUrl,
  runEmbeddingBatches,
  type EmbeddingBatchExecutionParams,
  type EmbeddingBatchStatus,
  type RemoteEmbeddingClient,
  uploadBatchJsonlFile,
  waitForEmbeddingBatch,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import {
  createProviderOperationDeadline,
  readProviderJsonResponse,
  resolveProviderOperationTimeoutMs,
  waitProviderOperationPollInterval,
} from "openclaw/plugin-sdk/provider-http";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";

type VoyageBatchRequest = {
  custom_id: string;
  body: {
    input: string | string[];
  };
};

const VOYAGE_BATCH_COMPLETION_WINDOW = "12h";
const VOYAGE_BATCH_MAX_REQUESTS = 50000;
const VOYAGE_BATCH_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;

async function readVoyageBatchError(params: {
  client: RemoteEmbeddingClient;
  errorFileId: string;
}): Promise<string | undefined> {
  return await readEmbeddingBatchErrorFile({
    readContent: () =>
      fetchEmbeddingBatchResource({
        client: params.client,
        path: `files/${params.errorFileId}/content`,
        label: "voyage.batch-error-file-content",
        parse: async (res) => {
          const bytes = await readResponseWithLimit(res, VOYAGE_BATCH_RESPONSE_MAX_BYTES, {
            onOverflow: ({ maxBytes }) =>
              new Error(`voyage batch error file content exceeds ${maxBytes} bytes`),
          });
          return new TextDecoder().decode(bytes);
        },
      }),
  });
}

export async function runVoyageEmbeddingBatches(
  params: {
    client: RemoteEmbeddingClient;
    dimensions?: number;
    agentId: string;
    requests: VoyageBatchRequest[];
  } & EmbeddingBatchExecutionParams,
): Promise<Map<string, number[]>> {
  return await runEmbeddingBatches({
    provider: "voyage",
    ...buildEmbeddingBatchGroupOptions(params, {
      maxRequests: VOYAGE_BATCH_MAX_REQUESTS,
      debugLabel: "memory embeddings: voyage batch submit",
    }),
    submit: async (group) => {
      const { client, agentId } = params;
      const inputFileId = await uploadBatchJsonlFile({
        client,
        requests: group,
        errorPrefix: "voyage batch file upload failed",
      });
      return await postJsonWithRetry<EmbeddingBatchStatus>({
        url: resolveEmbeddingEndpointUrl(client.baseUrl, "batches"),
        headers: buildBatchHeaders(client, { json: true }),
        ssrfPolicy: client.ssrfPolicy,
        resolveRequestHeaders: client.resolveRequestHeaders,
        body: {
          input_file_id: inputFileId,
          endpoint: EMBEDDING_BATCH_ENDPOINT,
          completion_window: VOYAGE_BATCH_COMPLETION_WINDOW,
          request_params: {
            model: client.model,
            ...voyageEmbeddingRequestFields("document", params.dimensions),
          },
          metadata: {
            source: "clawdbot-memory",
            agent: agentId,
          },
        },
        errorPrefix: "voyage batch create failed",
      });
    },
    readError: (errorFileId) => readVoyageBatchError({ client: params.client, errorFileId }),
    readOutput: (fileId, read) =>
      fetchEmbeddingBatchResource({
        client: params.client,
        path: `files/${fileId}/content`,
        label: "voyage.batch-file-content",
        parse: read,
      }),
    waitForBatch: async (batchInfo, pollIntervalMs, timeoutMs) => {
      const batchId = batchInfo.id;
      const client = params.client;
      const wait = params.wait;
      const debug = params.debug;
      const deadline = createProviderOperationDeadline({
        label: `voyage batch ${batchId}`,
        timeoutMs,
      });
      return await waitForEmbeddingBatch({
        provider: "voyage",
        batchId,
        wait,
        pollIntervalMs,
        timeoutMs,
        debug,
        initial: batchInfo,
        fetchStatus: (signal) =>
          fetchEmbeddingBatchResource({
            client,
            path: `batches/${batchId}`,
            label: "voyage.batch-status",
            signal,
            parse: (res) =>
              readProviderJsonResponse<EmbeddingBatchStatus>(res, "voyage-batch-status", {
                maxBytes: VOYAGE_BATCH_RESPONSE_MAX_BYTES,
              }),
          }),
        resolveTimeoutMs: () =>
          resolveProviderOperationTimeoutMs({ deadline, defaultTimeoutMs: timeoutMs }),
        waitForPoll: (delayMs) =>
          waitProviderOperationPollInterval({ deadline, pollIntervalMs: delayMs }),
        readError: async (errorFileId) => await readVoyageBatchError({ client, errorFileId }),
      });
    },
  });
}
