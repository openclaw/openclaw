// Only intermediate model-status snapshots are replaceable. Custody, access,
// topology and terminal changes must still be delivered in producer order.
export function createSessionChangeCoalescer() {
  const byConnection = new WeakMap<
    object,
    Map<string, { timer: NodeJS.Timeout; send: () => void }>
  >();
  return {
    defer(
      connection: object,
      payload: Record<string, unknown>,
      send: () => void,
      canDefer = true,
    ): boolean {
      if (typeof payload.sessionKey !== "string") return false;
      const key = JSON.stringify([payload.agentId ?? null, payload.sessionKey]);
      let pending = byConnection.get(connection);
      const previous = pending?.get(key);
      if (
        !canDefer ||
        payload.phase !== "model" ||
        payload.reason !== undefined ||
        payload.catalogChanged
      ) {
        // A newer same-session publication supersedes an intermediate model snapshot.
        if (previous) {
          clearTimeout(previous.timer);
          pending?.delete(key);
        }
        return false;
      }
      if (previous) {
        previous.send = send;
        return true;
      }
      if (!pending) {
        pending = new Map();
        byConnection.set(connection, pending);
      }
      if (pending.size >= 128) return false;
      const batch = pending;
      const timer = setTimeout(() => {
        const latest = batch.get(key);
        batch.delete(key);
        latest?.send();
      }, 1000);
      timer.unref?.();
      batch.set(key, { timer, send });
      return true;
    },
  };
}
