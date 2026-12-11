import { sleepWithAbort } from "@openclaw/retry";
import type { GatewayBrowserClient } from "../../api/gateway.ts";

type ChatReadLane = {
  critical: Set<Promise<void>>;
  optional?: Promise<void>;
};

// A client can serve multiple chat panes. Check at dispatch, since an optional
// read (or its retry) can have been queued before the user pressed Send.
const busyPanes = new WeakMap<object, Set<() => boolean>>();

export function observeChatTraffic(client: object, busy: () => boolean): () => void {
  const observers = busyPanes.get(client) ?? new Set<() => boolean>();
  busyPanes.set(client, observers);
  observers.add(busy);
  return () => observers.delete(busy);
}

export async function whenChatTrafficIdle<T>(
  client: object,
  read: () => T,
  signal?: AbortSignal,
  options?: { allowAbortedImmediateRead?: boolean },
): Promise<Awaited<T>> {
  let waited = false;
  while (Array.from(busyPanes.get(client) ?? []).some((busy) => busy())) {
    waited = true;
    await sleepWithAbort(250, signal);
  }
  if (waited || !options?.allowAbortedImmediateRead) {
    signal?.throwIfAborted();
  }
  return await read();
}

const lanes = new WeakMap<GatewayBrowserClient, ChatReadLane>();

function laneFor(client: GatewayBrowserClient): ChatReadLane {
  let lane = lanes.get(client);
  if (!lane) {
    lane = { critical: new Set() };
    lanes.set(client, lane);
  }
  return lane;
}

// Critical work never waits on the optional lane. Only yet-to-start reads yield.
export function prioritizeChatWork(
  client: GatewayBrowserClient,
  work: Promise<unknown>,
  capMs?: number,
): void {
  const { critical } = laneFor(client);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const release = work.then(
    () => {},
    () => {},
  );
  const settled =
    capMs === undefined
      ? release
      : Promise.race([
          release,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, capMs);
          }),
        ]);
  critical.add(settled);
  void settled.then(() => {
    clearTimeout(timer);
    critical.delete(settled);
  });
}

export async function waitForChatCriticalWork(client: GatewayBrowserClient): Promise<void> {
  const { critical } = laneFor(client);
  while (critical.size > 0) {
    await Promise.all(critical);
  }
}

export function scheduleChatOptionalRead<T>(
  client: GatewayBrowserClient,
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const lane = laneFor(client);
  const run = async () => {
    while (lane.critical.size > 0) {
      await Promise.all(lane.critical);
    }
    signal?.throwIfAborted();
    if (!signal) {
      return read();
    }
    const { promise: aborted, reject } = Promise.withResolvers<never>();
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([read(), aborted]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };
  const result = lane.optional ? lane.optional.then(run) : run();
  const settled = result.then(
    () => {},
    () => {},
  );
  lane.optional = settled;
  void settled.then(() => {
    if (lane.optional === settled) {
      lane.optional = undefined;
    }
  });
  return result;
}
