import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AccessHost } from "./access-host.ts";

export function observePeople(
  host: AccessHost,
  read: (isCurrent: () => boolean) => Promise<void>,
  isConnected = () => host.connection.connected,
  onInvalidate?: () => void,
  activity: "refresh" | "ignore" = "refresh",
) {
  let disposed = false;
  let connected = isConnected();
  let generation = 0;
  let inFlight: Promise<void> | undefined;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cancelTimer = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  const refresh = (): Promise<void> => {
    if (disposed || host.signal.aborted || !connected) {
      return Promise.resolve();
    }
    cancelTimer();
    if (inFlight) {
      pending = true;
      return inFlight;
    }
    pending = false;
    const current = generation;
    const isCurrent = () => !disposed && !host.signal.aborted && current === generation;
    const request = read(isCurrent).finally(() => {
      if (inFlight !== request) {
        return;
      }
      inFlight = undefined;
      if (pending && timer === undefined) {
        void refresh();
      }
    });
    inFlight = request;
    return request;
  };

  const stopEvents = host.onEvent("openclawId.people.changed", (payload) => {
    if (disposed || !connected || host.signal.aborted) {
      return;
    }
    const activityOnly = isRecord(payload) && payload.activityOnly === true;
    if (activityOnly && (activity === "ignore" || timer !== undefined)) {
      return;
    }
    if (!activityOnly && onInvalidate) {
      generation += 1;
      onInvalidate();
    }
    pending = true;
    cancelTimer();
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, 250);
  });
  const stopConnection = host.subscribe(() => {
    const next = isConnected();
    if (connected === next) {
      return;
    }
    connected = next;
    generation += 1;
    inFlight = undefined;
    pending = false;
    cancelTimer();
    if (connected) {
      void refresh();
    }
  });
  void refresh();
  return {
    refresh,
    dispose() {
      disposed = true;
      generation += 1;
      cancelTimer();
      stopEvents();
      stopConnection();
    },
  };
}
