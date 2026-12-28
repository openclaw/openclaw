import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { AccessHost } from "./access-host.ts";

export function createPeopleRefreshTimer(refresh: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    cancel,
    get pending() {
      return timer !== undefined;
    },
    schedule() {
      cancel();
      timer = setTimeout(() => {
        timer = undefined;
        refresh();
      }, 250);
    },
  };
}

export function observePeople(
  host: AccessHost,
  read: (isCurrent: () => boolean) => Promise<void>,
  retire: () => void,
  settled?: () => void,
) {
  let disposed = false;
  let connected = host.connection.connected;
  let { revision, client } = host.connection;
  let generation = 0;
  let inFlight: Promise<void> | undefined;
  let pending = false;
  let changeWaiting = false;
  const timer = createPeopleRefreshTimer(() => void refresh());

  const refresh = (): Promise<void> => {
    if (disposed || host.signal.aborted || !connected) {
      return Promise.resolve();
    }
    timer.cancel();
    if (inFlight) {
      pending = true;
      return inFlight;
    }
    pending = false;
    changeWaiting = false;
    const current = generation;
    const isCurrent = () => !disposed && !host.signal.aborted && current === generation;
    const request = read(isCurrent).finally(() => {
      if (!isCurrent()) {
        return;
      }
      inFlight = undefined;
      if (pending && !timer.pending) {
        void refresh();
      }
      settled?.();
    });
    inFlight = request;
    return request;
  };

  const stopEvents = host.onEvent("openclawId.people.changed", (payload) => {
    if (disposed || !connected || host.signal.aborted) {
      return;
    }
    pending = true;
    // Steady activity may delay its own refresh, but never one for a change to people.
    const activityOnly = asNullableRecord(payload)?.activityOnly === true;
    if (activityOnly && changeWaiting) {
      return;
    }
    changeWaiting = !activityOnly;
    timer.schedule();
  });
  const stopConnection = host.subscribe(() => {
    const next = host.connection;
    if (connected === next.connected && revision === next.revision && client === next.client) {
      return;
    }
    connected = next.connected;
    revision = next.revision;
    client = next.client;
    retire();
    generation += 1;
    inFlight = undefined;
    pending = false;
    changeWaiting = false;
    timer.cancel();
    if (connected) {
      void refresh();
    }
  });
  void refresh();
  return {
    refresh,
    get refreshing() {
      return timer.pending || inFlight !== undefined;
    },
    dispose() {
      disposed = true;
      generation += 1;
      timer.cancel();
      stopEvents();
      stopConnection();
    },
  };
}
