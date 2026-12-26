import { MAX_BUFFERED_BYTES, WEBSOCKET_CLOSE_GRACE_MS } from "../server-constants.js";

const interactiveMethods = new Set([
  "connect",
  "chat.send",
  "chat.abort",
  "sessions.messages.subscribe",
  "chat.history",
  "health.ping",
]);
const liveEvents = new Set(["chat", "agent", "session.message", "session.tool"]);

export function isInteractiveReply(method: string | undefined) {
  return method !== undefined && interactiveMethods.has(method);
}

export function isLiveChatEvent(event: string) {
  return liveEvents.has(event);
}

type Write = {
  bytes: number;
  write: () => void;
  failed?: (error: Error) => void;
  shutdown?: boolean;
  after?: Array<() => void>;
};
const MAX_QUEUE_FRAMES = 2048;
const MAX_BATCH_BYTES = 64 * 1024;
const MAX_BATCH_FRAMES = 16;

export function createOperatorWriteQueue(buffered: () => number, terminate: () => void) {
  const pending = new Set<Write>();
  let tail: Write | undefined;
  let waiters = 0;
  let bytes = 0;
  let stopped = false;
  let notice: Write | undefined;
  let shutdown: { close: () => void; deadline: NodeJS.Timeout } | undefined;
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
      if (item === tail) {
        tail = undefined;
      }
      if (item === notice) {
        notice = undefined;
      }
      bytes -= item.bytes;
      remaining -= item.bytes;
      let failed = false;
      try {
        item.write();
      } catch (cause) {
        failed = true;
        item.failed?.(cause instanceof Error ? cause : new Error("WebSocket send failed"));
      }
      item.after?.forEach((finish) => finish());
      if (failed) {
        terminate();
        break;
      }
    }
    immediate = undefined;
    timer = undefined;
    if (pending.size) {
      schedule();
    } else {
      shutdown?.close();
    }
  };
  return {
    get bytes() {
      return bytes;
    },
    get draining() {
      return shutdown !== undefined;
    },
    drainShutdown(close: () => void) {
      if (!notice || stopped) {
        return false;
      }
      shutdown = { close, deadline: setTimeout(terminate, WEBSOCKET_CLOSE_GRACE_MS) };
      return true;
    },
    enqueue(item: Write) {
      if (
        stopped ||
        shutdown ||
        pending.size >= MAX_QUEUE_FRAMES ||
        bytes + buffered() + item.bytes > MAX_BUFFERED_BYTES
      ) {
        return false;
      }
      pending.add(item);
      tail = item;
      if (item.shutdown) {
        notice = item;
      }
      bytes += item.bytes;
      if (!immediate && !timer) {
        schedule();
      }
      return true;
    },
    afterPending(settle: () => void) {
      if (!tail) {
        settle();
        return;
      }
      if (waiters >= MAX_QUEUE_FRAMES) {
        terminate();
        settle();
        return;
      }
      waiters++;
      const deadline = setTimeout(terminate, WEBSOCKET_CLOSE_GRACE_MS);
      (tail.after ??= []).push(() => {
        waiters--;
        clearTimeout(deadline);
        settle();
      });
    },
    stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      clearTimeout(shutdown?.deadline);
      shutdown = undefined;
      notice = undefined;
      clearImmediate(immediate);
      clearTimeout(timer);
      const error = new Error("WebSocket closed before write");
      bytes = 0;
      tail = undefined;
      for (const item of pending) {
        item.failed?.(error);
        item.after?.forEach((finish) => finish());
      }
      pending.clear();
    },
  };
}
