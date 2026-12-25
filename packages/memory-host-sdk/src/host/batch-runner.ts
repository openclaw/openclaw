import { resolveSafeTimeoutDelayMs } from "../../../gateway-client/src/timeouts.js";
import { formatBatchErrorDetail } from "./batch-error-utils.js";
import { readEmbeddingBatchJsonl } from "./batch-output.js";
import type { EmbeddingBatchStatus, ProviderBatchOutputLine } from "./batch-provider-common.js";
import { getBatchResponseError } from "./batch-response-error.js";
import {
  resolveBatchCompletionFromStatus,
  throwIfBatchCompletionError,
  type BatchCompletionResult,
} from "./batch-status.js";
import { splitBatchRequestsByLimits } from "./batch-utils.js";
import { runWithConcurrency } from "./concurrency.js";

export type EmbeddingBatchExecutionParams = {
  signal?: AbortSignal;
  wait: boolean;
  pollIntervalMs: number;
  timeoutMs: number;
  concurrency: number;
  debug?: (message: string, data?: Record<string, unknown>) => void;
};

type EmbeddingBatchGroupRunArgs<TRequest> = {
  group: TRequest[];
  groupIndex: number;
  groups: number;
  byCustomId: Map<string, number[]>;
  pollIntervalMs: number;
  timeoutMs: number;
};

type EmbeddingBatchSplitArgs<TRequest> = {
  error: unknown;
  group: TRequest[];
  parts: TRequest[][];
  groupIndex: number;
  groups: number;
  depth: number;
};

function resolveEmbeddingBatchPollIntervalMs(params: {
  pollIntervalMs: number;
  timeoutMs: number;
}): number {
  const safePollIntervalMs = resolveSafeTimeoutDelayMs(params.pollIntervalMs);
  const safeTimeoutMs =
    typeof params.timeoutMs === "number" &&
    Number.isFinite(params.timeoutMs) &&
    params.timeoutMs > 0
      ? resolveSafeTimeoutDelayMs(params.timeoutMs)
      : safePollIntervalMs;
  return Math.min(safePollIntervalMs, safeTimeoutMs);
}

export async function runEmbeddingBatchGroups<TRequest>(params: {
  requests: TRequest[];
  signal?: AbortSignal;
  maxRequests: number;
  maxJsonlBytes?: number;
  wait: EmbeddingBatchExecutionParams["wait"];
  pollIntervalMs: EmbeddingBatchExecutionParams["pollIntervalMs"];
  timeoutMs: EmbeddingBatchExecutionParams["timeoutMs"];
  concurrency: EmbeddingBatchExecutionParams["concurrency"];
  debugLabel: string;
  debug?: EmbeddingBatchExecutionParams["debug"];
  shouldSplitGroupOnError?: (error: unknown, group: TRequest[]) => boolean;
  onSplitGroup?: (args: EmbeddingBatchSplitArgs<TRequest>) => void;
  runGroup: (args: EmbeddingBatchGroupRunArgs<TRequest>) => Promise<void>;
}): Promise<Map<string, number[]>> {
  params.signal?.throwIfAborted();
  if (params.requests.length === 0) {
    return new Map();
  }
  const groups = splitBatchRequestsByLimits(params.requests, {
    maxRequests: params.maxRequests,
    maxJsonlBytes: params.maxJsonlBytes,
  });
  const byCustomId = new Map<string, number[]>();
  const pollIntervalMs = resolveEmbeddingBatchPollIntervalMs(params);
  const runGroup = async (group: TRequest[], groupIndex: number, depth = 0): Promise<void> => {
    params.signal?.throwIfAborted();
    try {
      await params.runGroup({
        group,
        groupIndex,
        groups: groups.length,
        byCustomId,
        pollIntervalMs,
        timeoutMs: params.timeoutMs,
      });
      params.signal?.throwIfAborted();
    } catch (error) {
      params.signal?.throwIfAborted();
      if (group.length <= 1 || !params.shouldSplitGroupOnError?.(error, group)) {
        throw error;
      }
      const splitAt = Math.ceil(group.length / 2);
      const parts = [group.slice(0, splitAt), group.slice(splitAt)];
      params.onSplitGroup?.({
        error,
        group,
        parts,
        groupIndex,
        groups: groups.length,
        depth,
      });
      for (const part of parts) {
        await runGroup(part, groupIndex, depth + 1);
      }
    }
  };
  const tasks = groups.map((group, groupIndex) => () => runGroup(group, groupIndex));

  params.debug?.(params.debugLabel, {
    requests: params.requests.length,
    groups: groups.length,
    maxRequests: params.maxRequests,
    maxJsonlBytes: params.maxJsonlBytes,
    wait: params.wait,
    concurrency: params.concurrency,
    pollIntervalMs,
    timeoutMs: params.timeoutMs,
  });

  await runWithConcurrency(tasks, params.concurrency);
  return byCustomId;
}

export function buildEmbeddingBatchGroupOptions<TRequest>(
  params: { requests: TRequest[] } & EmbeddingBatchExecutionParams,
  options: { maxRequests: number; maxJsonlBytes?: number; debugLabel: string },
) {
  const pollIntervalMs = resolveEmbeddingBatchPollIntervalMs(params);
  return {
    requests: params.requests,
    signal: params.signal,
    maxRequests: options.maxRequests,
    maxJsonlBytes: options.maxJsonlBytes,
    wait: params.wait,
    pollIntervalMs,
    timeoutMs: params.timeoutMs,
    concurrency: params.concurrency,
    debug: params.debug,
    debugLabel: options.debugLabel,
  };
}

export async function runEmbeddingBatches<
  TRequest extends { custom_id: string },
  TStatus extends EmbeddingBatchStatus,
>(
  params: Omit<Parameters<typeof runEmbeddingBatchGroups<TRequest>>[0], "runGroup"> & {
    provider: string;
    submit: (group: TRequest[]) => Promise<TStatus>;
    waitForBatch: (
      status: TStatus & { id: string },
      pollIntervalMs: number,
      timeoutMs: number,
    ) => Promise<BatchCompletionResult>;
    readError: (errorFileId: string) => Promise<string | undefined>;
    readOutput: (fileId: string, read: (response: Response) => Promise<void>) => Promise<void>;
  },
): Promise<Map<string, number[]>> {
  return await runEmbeddingBatchGroups({
    ...params,
    runGroup: async ({ group, groupIndex, groups, byCustomId, pollIntervalMs, timeoutMs }) => {
      const status = await params.submit(group);
      if (!status.id) {
        throw new Error(`${params.provider} batch create failed: missing batch id`);
      }
      const batchId = status.id;
      params.debug?.(`memory embeddings: ${params.provider} batch created`, {
        batchId,
        status: status.status,
        group: groupIndex + 1,
        groups,
        requests: group.length,
      });
      await throwIfBatchCompletionError({
        provider: params.provider,
        status,
        readError: params.readError,
      });
      let completed: BatchCompletionResult;
      if (status.status === "completed") {
        completed = resolveBatchCompletionFromStatus({
          provider: params.provider,
          batchId,
          status,
        });
      } else {
        if (!params.wait) {
          throw new Error(
            `${params.provider} batch ${batchId} submitted; enable remote.batch.wait to await completion`,
          );
        }
        completed = await params.waitForBatch(
          { ...status, id: batchId },
          pollIntervalMs,
          timeoutMs,
        );
        if (!completed.outputFileId) {
          throw new Error(`${params.provider} batch ${batchId} completed without output file`);
        }
      }
      const errors: string[] = [];
      const remaining = new Set(group.map((request) => request.custom_id));
      await params.readOutput(completed.outputFileId, async (response) => {
        await readEmbeddingBatchJsonl<ProviderBatchOutputLine>(response, {
          label: `${params.provider}.batch-file-content`,
          maxRecords: group.length,
          onRecord: (line) => {
            const customId = line.custom_id;
            if (!customId || !remaining.has(customId)) {
              return errors.length === 0 && remaining.size > 0;
            }
            remaining.delete(customId);

            const errorMessage = line.error?.message;
            if (errorMessage) {
              errors.push(`${customId}: ${errorMessage}`);
              return false;
            }

            const batchResponse = line.response;
            const statusCode = batchResponse?.status_code ?? 0;
            if (statusCode >= 400) {
              errors.push(
                `${customId}: ${getBatchResponseError(batchResponse) || "unknown error"}`,
              );
              return false;
            }

            const data =
              batchResponse?.body && typeof batchResponse.body === "object"
                ? (batchResponse.body.data ?? [])
                : [];
            const embedding = data[0]?.embedding ?? [];
            if (
              !Array.isArray(embedding) ||
              embedding.length === 0 ||
              !embedding.every(Number.isFinite)
            ) {
              errors.push(`${customId}: ${embedding?.length ? "invalid" : "empty"} embedding`);
              return false;
            }
            byCustomId.set(customId, embedding);
            return errors.length === 0 && remaining.size > 0;
          },
        });
      });
      if (errors.length > 0) {
        throw new Error(
          `${params.provider} batch ${batchId} failed: ${formatBatchErrorDetail(errors[0]) ?? "unknown error"}`,
        );
      }
      if (remaining.size > 0) {
        throw new Error(
          `${params.provider} batch ${batchId} missing ${remaining.size} embedding responses`,
        );
      }
    },
  });
}
