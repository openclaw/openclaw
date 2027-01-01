import { truncateUtf8Prefix } from "../utils/utf8-truncate.js";
import type { NodeHostClient } from "./client.js";
import type { NodeInvokeRequestPayload } from "./invoke-types.js";

const PROGRESS_CHUNK_BYTES = 16 * 1024;
const MIN_HEARTBEAT_INTERVAL_MS = 250;
const MAX_HEARTBEAT_INTERVAL_MS = 5_000;

function resolveNodeInvokeHeartbeatInterval(idleTimeoutMs: number): number {
  return Math.max(
    MIN_HEARTBEAT_INTERVAL_MS,
    Math.min(MAX_HEARTBEAT_INTERVAL_MS, Math.floor(idleTimeoutMs / 2)),
  );
}

export function createNodeInvokeProgressWriter(params: {
  client: NodeHostClient;
  frame: NodeInvokeRequestPayload;
  idleTimeoutMs: number;
  signal?: AbortSignal;
  onError: (error: Error) => void;
}) {
  let seq = 0;
  let queue = Promise.resolve();
  let progressError: Error | undefined;
  let heartbeatQueued = false;
  let heartbeatDirty = false;
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  let recurringHeartbeats = false;
  let stopped = false;
  let lastProgressAt = 0;
  const heartbeatIntervalMs = resolveNodeInvokeHeartbeatInterval(params.idleTimeoutMs);

  const recordError = (error: unknown) => {
    progressError = error instanceof Error ? error : new Error(String(error));
    params.onError(progressError);
  };

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    queue = queue.then(task).catch(recordError);
    return queue;
  };

  const sendChunk = async (chunk: string) => {
    params.signal?.throwIfAborted();
    await params.client.request(
      "node.invoke.progress",
      {
        invokeId: params.frame.id,
        nodeId: params.frame.nodeId,
        seq,
        chunk,
      },
      params.signal || params.frame.traceparent
        ? { signal: params.signal, traceparent: params.frame.traceparent }
        : undefined,
    );
    seq += 1;
  };

  const sendText = async (text: string) => {
    let remaining = text;
    while (remaining) {
      const chunk = truncateUtf8Prefix(remaining, PROGRESS_CHUNK_BYTES);
      if (!chunk) {
        break;
      }
      await sendChunk(chunk);
      remaining = remaining.slice(chunk.length);
    }
  };

  const queueHeartbeat = () => {
    if (stopped) {
      return;
    }
    if (heartbeatQueued) {
      heartbeatDirty = true;
      return;
    }
    heartbeatQueued = true;
    const delayMs = Math.max(0, heartbeatIntervalMs - (performance.now() - lastProgressAt));
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = undefined;
      void enqueue(async () => {
        await sendChunk("");
        lastProgressAt = performance.now();
      }).finally(() => {
        heartbeatQueued = false;
        if ((heartbeatDirty || recurringHeartbeats) && !stopped) {
          heartbeatDirty = false;
          queueHeartbeat();
        }
      });
    }, delayMs);
  };

  return {
    write(text: string): Promise<void> {
      if (!text || stopped) {
        return queue;
      }
      lastProgressAt = performance.now();
      return enqueue(() => sendText(text));
    },
    queueHeartbeat,
    startHeartbeats(): void {
      recurringHeartbeats = true;
      queueHeartbeat();
    },
    stopHeartbeats(): void {
      recurringHeartbeats = false;
      heartbeatDirty = false;
      clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
      heartbeatQueued = false;
    },
    async flush(): Promise<void> {
      await queue.catch(() => {});
    },
    stop(): void {
      stopped = true;
      recurringHeartbeats = false;
      heartbeatDirty = false;
      clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
    },
    get error(): Error | undefined {
      return progressError;
    },
  };
}
