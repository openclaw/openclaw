import { coerceErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  buildBatchHeaders,
  buildEmbeddingBatchGroupOptions,
  EMBEDDING_BATCH_ENDPOINT,
  extractBatchErrorMessage,
  formatBatchErrorDetail,
  formatUnavailableBatchError,
  postJsonWithRetry,
  resolveEmbeddingEndpointUrl,
  runEmbeddingBatches,
  type EmbeddingBatchExecutionParams,
  type EmbeddingBatchStatus,
  type ProviderBatchOutputLine,
  uploadBatchJsonlFile,
  waitForEmbeddingBatch,
  withRemoteHttpResponse,
} from "openclaw/plugin-sdk/memory-core-host-engine-embeddings";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  assertOkOrThrowProviderError,
  createProviderOperationDeadline,
  readProviderJsonResponse,
  readProviderTextResponse,
  resolveProviderOperationTimeoutMs,
  waitProviderOperationPollInterval,
} from "openclaw/plugin-sdk/provider-http";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenAiEmbeddingClient } from "./embedding-provider.js";

type OpenAiBatchRequest = {
  custom_id: string;
  method: "POST";
  url: "/v1/embeddings";
  body: {
    model: string;
    input: string;
  };
};

type OpenAiBatchStatus = EmbeddingBatchStatus & {
  request_counts?: {
    total?: number;
    completed?: number;
    failed?: number;
  };
};

export const OPENAI_BATCH_ENDPOINT = EMBEDDING_BATCH_ENDPOINT;
const OPENAI_BATCH_COMPLETION_WINDOW = "24h";
const OPENAI_BATCH_MAX_REQUESTS = 50000;
const OPENAI_BATCH_MAX_JSONL_BYTES = 190 * 1024 * 1024;
const OPENAI_BATCH_MAX_POLL_BACKOFF_MS = 5 * 60_000;

async function withOpenAiBatchTimeout<T>(
  phase: string,
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  callerSignal?.throwIfAborted();
  const timeoutSignal = AbortSignal.timeout(resolveTimerTimeoutMs(timeoutMs, 1));
  const signal = callerSignal ? AbortSignal.any([timeoutSignal, callerSignal]) : timeoutSignal;
  try {
    return await run(signal);
  } catch (error) {
    callerSignal?.throwIfAborted();
    if (!timeoutSignal.aborted) {
      throw error;
    }
    throw new Error(`openai batch ${phase} timed out after ${timeoutMs}ms`, { cause: error });
  }
}

async function submitOpenAiBatch(params: {
  openAi: OpenAiEmbeddingClient;
  requests: OpenAiBatchRequest[];
  agentId: string;
  signal: AbortSignal;
}): Promise<OpenAiBatchStatus> {
  const inputFileId = await uploadBatchJsonlFile({
    client: params.openAi,
    requests: params.requests,
    errorPrefix: "openai batch file upload failed",
    signal: params.signal,
  });

  return await postJsonWithRetry<OpenAiBatchStatus>({
    url: resolveEmbeddingEndpointUrl(params.openAi.baseUrl, "batches"),
    headers: buildBatchHeaders(params.openAi, { json: true }),
    ssrfPolicy: params.openAi.ssrfPolicy,
    fetchImpl: params.openAi.fetchImpl,
    resolveRequestHeaders: params.openAi.resolveRequestHeaders,
    body: {
      input_file_id: inputFileId,
      endpoint: OPENAI_BATCH_ENDPOINT,
      completion_window: OPENAI_BATCH_COMPLETION_WINDOW,
      metadata: {
        source: "openclaw-memory",
        agent: params.agentId,
      },
    },
    errorPrefix: "openai batch create failed",
    signal: params.signal,
  });
}

async function fetchOpenAiBatchResource<T>(params: {
  openAi: OpenAiEmbeddingClient;
  path: string;
  label: string;
  signal?: AbortSignal;
  parse: (res: Response) => Promise<T>;
}): Promise<T> {
  return await withRemoteHttpResponse({
    url: resolveEmbeddingEndpointUrl(params.openAi.baseUrl, params.path),
    ssrfPolicy: params.openAi.ssrfPolicy,
    fetchImpl: params.openAi.fetchImpl,
    resolveRequestHeaders: params.openAi.resolveRequestHeaders,
    signal: params.signal,
    init: {
      headers: buildBatchHeaders(params.openAi, { json: true }),
    },
    onResponse: async (res, requestHeaders) => {
      await assertOkOrThrowProviderError(res, params.label, {
        requestHeaders,
        signal: params.signal,
      });
      return await params.parse(res);
    },
  });
}

function formatOpenAiBatchDiagnostic(error: unknown): string {
  return formatBatchErrorDetail(coerceErrorMessage(error)) ?? "unknown error";
}

function isOpenAiBatchUploadTooLargeError(error: unknown): boolean {
  const message = coerceErrorMessage(error);
  if (!/openai batch file upload failed/i.test(message)) {
    return false;
  }
  return (
    /\b413\b/.test(message) ||
    /payload too large/i.test(message) ||
    /request body too large/i.test(message) ||
    /file too large/i.test(message) ||
    /maximum allowed/i.test(message) ||
    /max(?:imum)? (?:body|payload|file) (?:size )?(?:exceeded|limit)/i.test(message)
  );
}

function parseOpenAiBatchOutput(text: string): ProviderBatchOutputLine[] {
  return normalizeStringEntries(text.split("\n")).map(parseOpenAiBatchOutputLine);
}

function parseOpenAiBatchOutputLine(line: string): ProviderBatchOutputLine {
  try {
    return JSON.parse(line) as ProviderBatchOutputLine;
  } catch {
    throw new Error("OpenAI embedding batch output contained malformed JSONL");
  }
}

async function readOpenAiBatchError(params: {
  openAi: OpenAiEmbeddingClient;
  errorFileId: string;
  signal?: AbortSignal;
  timeoutMs: number;
}): Promise<string | undefined> {
  try {
    const content = await withOpenAiBatchTimeout(
      "error file download",
      params.timeoutMs,
      params.signal,
      (signal) =>
        fetchOpenAiBatchResource({
          openAi: params.openAi,
          path: `/files/${params.errorFileId}/content`,
          label: "openai.batch-file-content",
          signal,
          parse: (res) => readProviderTextResponse(res, "openai.batch-file-content"),
        }),
    );
    const lines = parseOpenAiBatchOutput(content);
    return formatBatchErrorDetail(extractBatchErrorMessage(lines));
  } catch (err) {
    params.signal?.throwIfAborted();
    return formatUnavailableBatchError(err);
  }
}

function formatOpenAiBatchProgress(status: OpenAiBatchStatus): string {
  const counts = status.request_counts;
  if (!counts || typeof counts.total !== "number") {
    return "";
  }
  const completed = typeof counts.completed === "number" ? counts.completed : 0;
  const failed = typeof counts.failed === "number" ? counts.failed : 0;
  return `; progress ${completed}/${counts.total} failed=${failed}`;
}

function isRetryableOpenAiBatchPollError(error: unknown): boolean {
  const message = coerceErrorMessage(error);
  const status =
    error && typeof error === "object" ? (error as { status?: unknown }).status : undefined;
  return (
    (typeof status === "number" &&
      (status === 408 ||
        status === 409 ||
        status === 425 ||
        status === 429 ||
        (status >= 500 && status <= 599))) ||
    /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN)\b|fetch failed|network error/i.test(message)
  );
}

export async function runOpenAiEmbeddingBatches(
  params: {
    openAi: OpenAiEmbeddingClient;
    agentId: string;
    requests: OpenAiBatchRequest[];
    maxJsonlBytes?: number;
  } & EmbeddingBatchExecutionParams,
): Promise<Map<string, number[]>> {
  return await runEmbeddingBatches({
    provider: "openai",
    ...buildEmbeddingBatchGroupOptions(params, {
      maxRequests: OPENAI_BATCH_MAX_REQUESTS,
      maxJsonlBytes: params.maxJsonlBytes ?? OPENAI_BATCH_MAX_JSONL_BYTES,
      debugLabel: "memory embeddings: openai batch submit",
    }),
    shouldSplitGroupOnError: isOpenAiBatchUploadTooLargeError,
    onSplitGroup: ({ error, group, parts, depth }) => {
      params.debug?.("memory embeddings: openai batch upload too large; splitting group", {
        requests: group.length,
        parts: parts.map((part) => part.length),
        depth,
        error: formatOpenAiBatchDiagnostic(error),
      });
    },
    submit: (group) =>
      withOpenAiBatchTimeout("submit", params.timeoutMs, params.signal, (signal) =>
        submitOpenAiBatch({
          openAi: params.openAi,
          requests: group,
          agentId: params.agentId,
          signal,
        }),
      ),
    readError: (errorFileId) =>
      readOpenAiBatchError({
        openAi: params.openAi,
        errorFileId,
        timeoutMs: params.timeoutMs,
        signal: params.signal,
      }),
    readOutput: (fileId, parse) =>
      withOpenAiBatchTimeout("output download", params.timeoutMs, params.signal, (signal) =>
        fetchOpenAiBatchResource({
          openAi: params.openAi,
          path: `/files/${fileId}/content`,
          label: "openai.batch-file-content",
          signal,
          parse,
        }),
      ),
    waitForBatch: async (batchInfo, pollIntervalMs, timeoutMs) => {
      const batchId = batchInfo.id;
      const { openAi, wait, debug } = params;
      const deadline = createProviderOperationDeadline({
        label: `openai batch ${batchId}`,
        timeoutMs,
      });
      return await waitForEmbeddingBatch({
        signal: params.signal,
        provider: "openai",
        batchId,
        wait,
        pollIntervalMs,
        timeoutMs,
        debug,
        initial: batchInfo,
        fetchStatus: (signal) =>
          fetchOpenAiBatchResource({
            openAi,
            path: `/batches/${batchId}`,
            label: "openai.batch-status",
            signal,
            parse: (res) => readProviderJsonResponse<OpenAiBatchStatus>(res, "openai.batch-status"),
          }),
        resolveTimeoutMs: () =>
          resolveProviderOperationTimeoutMs({ deadline, defaultTimeoutMs: timeoutMs }),
        waitForPoll: (delayMs) =>
          waitProviderOperationPollInterval({
            deadline,
            pollIntervalMs: delayMs,
            signal: params.signal,
          }),
        readError: async (errorFileId) =>
          await readOpenAiBatchError({ openAi, errorFileId, timeoutMs, signal: params.signal }),
        backoff: {
          maxDelayMs: OPENAI_BATCH_MAX_POLL_BACKOFF_MS,
          shouldRetry: isRetryableOpenAiBatchPollError,
          formatError: formatOpenAiBatchDiagnostic,
          formatProgress: formatOpenAiBatchProgress,
        },
      });
    },
  });
}
