import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import type {
  QaBusEvent,
  QaBusMessage,
  QaBusStateSnapshot,
  QaBusThread,
  QaBusWaitForInput,
} from "openclaw/plugin-sdk/qa-channel-protocol";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";

export function throwQaBusClosed(): never {
  throw new Error("qa-bus closed");
}

export type QaBusWaitMatch = QaBusEvent | QaBusMessage | QaBusThread;

type Waiter = {
  settle: (snapshot: QaBusStateSnapshot, publishedAt: number) => boolean;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

function createQaBusMatcher(
  input: QaBusWaitForInput,
): (snapshot: QaBusStateSnapshot) => QaBusWaitMatch | null {
  return (snapshot) => {
    if (input.kind === "event-kind") {
      return snapshot.events.find((event) => event.kind === input.eventKind) ?? null;
    }
    if (input.kind === "thread-id") {
      return snapshot.threads.find((thread) => thread.id === input.threadId) ?? null;
    }
    return (
      snapshot.messages.find(
        (message) =>
          !message.deleted &&
          (!input.direction || message.direction === input.direction) &&
          message.text.includes(input.textIncludes),
      ) ?? null
    );
  };
}

export function createQaBusWaiterStore(getSnapshot: () => QaBusStateSnapshot) {
  const waiters = new Set<Waiter>();
  let readSnapshot = getSnapshot;

  const waitForMatch = async <T>(
    matcher: (snapshot: QaBusStateSnapshot) => T | null,
    timeoutMs: number | undefined,
    observation?: { assertHealthy: () => void; describeTimeout: () => string },
  ): Promise<T> => {
    const resolvedTimeoutMs = Number.isFinite(timeoutMs)
      ? resolveTimerTimeoutMs(timeoutMs, 0, 0)
      : resolveTimeoutMs("plugin.qa-lab.bus.wait", 5_000);
    const deadline = Date.now() + resolvedTimeoutMs;
    const timeoutError = () =>
      new Error(
        observation
          ? `timed out after ${resolvedTimeoutMs}ms; ${observation.describeTimeout()}`
          : `qa-bus wait timeout after ${resolvedTimeoutMs}ms`,
      );
    if (observation && resolvedTimeoutMs === 0) {
      throw timeoutError();
    }
    const immediate = matcher(readSnapshot());
    if (immediate !== null) {
      return immediate;
    }
    return await new Promise<T>((resolve, reject) => {
      const nextDelay = () => Math.max(0, Math.min(100, deadline - Date.now()));
      const onTimer = () => {
        try {
          if (observation && Date.now() < deadline) {
            observation.assertHealthy();
            waiter.timer = setTimeout(onTimer, nextDelay());
            return;
          }
          reject(timeoutError());
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
        waiters.delete(waiter);
      };
      const waiter: Waiter = {
        settle(snapshot, publishedAt) {
          if (observation && publishedAt >= deadline) {
            reject(timeoutError());
            return true;
          }
          const match = matcher(snapshot);
          if (match === null) {
            return false;
          }
          resolve(match);
          return true;
        },
        reject,
        timer: setTimeout(onTimer, observation ? nextDelay() : resolvedTimeoutMs),
      };
      waiters.add(waiter);
    });
  };

  return {
    waitForMatch,
    reset(reason = "qa-bus reset", terminal = false) {
      readSnapshot = terminal ? throwQaBusClosed : readSnapshot;
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(reason));
      }
      waiters.clear();
    },
    settle() {
      if (waiters.size === 0) {
        return;
      }
      const publishedAt = Date.now();
      const snapshot = readSnapshot();
      for (const waiter of Array.from(waiters)) {
        try {
          if (!waiter.settle(snapshot, publishedAt)) {
            continue;
          }
        } catch (error) {
          waiter.reject(error instanceof Error ? error : new Error(String(error)));
        }
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
      }
    },
    waitFor(input: QaBusWaitForInput) {
      return waitForMatch(createQaBusMatcher(input), input.timeoutMs);
    },
    async waitForCursorAdvance(
      afterCursor: number,
      timeoutMs: number,
      shouldResolve?: (snapshot: QaBusStateSnapshot) => boolean,
    ) {
      await waitForMatch(
        (snapshot) =>
          snapshot.cursor > afterCursor && (!shouldResolve || shouldResolve(snapshot))
            ? true
            : null,
        timeoutMs,
      );
    },
  };
}
