import { MAX_BUFFERED_BYTES, WEBSOCKET_CLOSE_GRACE_MS } from "../server-constants.js";

const interactiveMethods = new Set([
  "connect",
  "chat.send",
  "chat.abort",
  "sessions.messages.subscribe",
  "chat.history",
  "health.ping",
]);

export function isInteractiveReply(method: string | undefined) {
  return method !== undefined && interactiveMethods.has(method);
}

type Write = {
  bytes: number;
  write: () => void;
  failed?: (error: Error) => void;
  shutdown?: boolean;
};
const MAX_QUEUE_FRAMES = 2048;
const MAX_BATCH_BYTES = 64 * 1024;
const MAX_BATCH_FRAMES = 16;

export function createOperatorWriteQueue(buffered: () => number, terminate: () => void) {
  const pending = new Set<Write>();
  let bytes = 0;
  let stopped = false;
  let notice: Write | undefined;
  let closing: { close: () => void; deadline: NodeJS.Timeout } | undefined;
  let immediate: NodeJS.Immediate | undefined;
  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    if (buffered() >= MAX_BATCH_BYTES) {
      timer = setTimeout(drain, 8);
    } else {
      immediate = setImmediate(drain);
    }
  };
  const drain = () => {
    let remaining = MAX_BATCH_BYTES;
    let count = Math.min(pending.size, MAX_BATCH_FRAMES);
    for (const item of pending) {
      if (
        !count-- ||
        (remaining < MAX_BATCH_BYTES && item.bytes > remaining) ||
        buffered() >= MAX_BATCH_BYTES
      ) {
        break;
      }
      pending.delete(item);
      if (item === notice) {
        notice = undefined;
      }
      bytes -= item.bytes;
      remaining -= item.bytes;
      try {
        item.write();
      } catch (cause) {
        item.failed?.(cause instanceof Error ? cause : new Error("WebSocket send failed"));
        terminate();
        break;
      }
    }
    immediate = undefined;
    timer = undefined;
    if (pending.size) {
      schedule();
    } else {
      closing?.close();
    }
  };
  return {
    get full() {
      return pending.size >= MAX_QUEUE_FRAMES;
    },
    get bytes() {
      return bytes;
    },
    get draining() {
      return closing !== undefined;
    },
    drainForClose(reason: "restart" | "refusal", close: () => void) {
      if (stopped || !pending.size || (reason === "restart" && !notice)) {
        return false;
      }
      closing ??= { close, deadline: setTimeout(terminate, WEBSOCKET_CLOSE_GRACE_MS) };
      return true;
    },
    enqueue(item: Write) {
      if (
        stopped ||
        closing ||
        pending.size >= MAX_QUEUE_FRAMES ||
        bytes + buffered() + item.bytes > MAX_BUFFERED_BYTES
      ) {
        return false;
      }
      pending.add(item);
      if (item.shutdown) {
        notice = item;
      }
      bytes += item.bytes;
      if (!immediate && !timer) {
        schedule();
      }
      return true;
    },
    stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      clearTimeout(closing?.deadline);
      closing = undefined;
      notice = undefined;
      clearImmediate(immediate);
      clearTimeout(timer);
      const error = new Error("WebSocket closed before write");
      bytes = 0;
      for (const item of pending) {
        item.failed?.(error);
      }
      pending.clear();
    },
  };
}
