import type { GatewayBrowserClient } from "../../api/gateway.ts";

type ChatReadLane = {
  critical: Set<Promise<void>>;
  optional?: Promise<void>;
};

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
export function prioritizeChatWork(client: GatewayBrowserClient, work: Promise<unknown>): void {
  const { critical } = laneFor(client);
  const settled = work.then(
    () => {},
    () => {},
  );
  critical.add(settled);
  void settled.then(() => critical.delete(settled));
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
