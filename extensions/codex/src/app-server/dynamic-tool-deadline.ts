type DeadlineListener = (timeoutMs: number | null) => void;

export function createDynamicToolDeadline(initialTimeoutMs: number | null) {
  let deadline = initialTimeoutMs === null ? null : performance.now() + initialTimeoutMs;
  const listeners = new Set<DeadlineListener>();
  return {
    follow(listener: DeadlineListener | undefined) {
      if (!listener) {
        return;
      }
      listener(deadline === null ? null : Math.max(1, deadline - performance.now()));
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update(timeoutMs: number) {
      deadline = performance.now() + timeoutMs;
      for (const listener of listeners) {
        listener(timeoutMs);
      }
    },
    close() {
      listeners.clear();
    },
  };
}
