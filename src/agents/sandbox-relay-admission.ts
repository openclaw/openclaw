type PendingMessage = {
  data: { jsonrpc?: unknown; method?: unknown; id?: unknown } | null | undefined;
  abort: () => void;
  forward: () => void;
};

// This module also runs in the sandbox proxy via the runtime script generator.
// The proxy owns the port and render lifecycle; this queue owns pending work only.
export function createRelayAdmission(
  busy: (id: unknown) => void,
  overload: () => void,
  capacity = 256,
) {
  const pending = new Map<number, PendingMessage>();
  function isRequest({ data }: PendingMessage) {
    return hasId(data) && typeof data?.method === "string";
  }
  function hasId(data: PendingMessage["data"]) {
    return (
      data?.jsonrpc === "2.0" &&
      (typeof data.id === "string" || typeof data.id === "number" || data.id === null)
    );
  }
  function discard(id: number) {
    const message = pending.get(id);
    pending.delete(id);
    message?.abort();
  }
  function makeRoom(message: PendingMessage) {
    const { data } = message;
    const priority =
      data?.method === "notifications/cancelled" ||
      data?.method === "ui/notifications/request-teardown" ||
      (hasId(data) && typeof data?.method !== "string");
    if (!priority) {
      if (isRequest(message)) {
        busy(data?.id);
      }
      return false;
    }
    // Displace only work that has not reached the host and can be settled.
    for (const [id, queued] of pending) {
      if (isRequest(queued)) {
        discard(id);
        busy(queued.data?.id);
        return true;
      }
    }
    // Dropping a completion or teardown could leave the host waiting forever.
    overload();
    return false;
  }
  return {
    enqueue(id: number, message: PendingMessage) {
      if (pending.size >= capacity && !makeRoom(message)) {
        message.abort();
        return false;
      }
      pending.set(id, message);
      return true;
    },
    acknowledge(id: number) {
      const message = pending.get(id);
      pending.delete(id);
      message?.forward();
    },
    discard,
    clear() {
      for (const id of pending.keys()) {
        discard(id);
      }
    },
  };
}
