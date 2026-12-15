export function notifyListeners<T>(
  listeners: Iterable<(event: T) => void>,
  event: T,
  onError?: (error: unknown) => void,
): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (error) {
      onError?.(error);
    }
  }
}

export function registerListener<T>(
  listeners: Set<(event: T) => void>,
  listener: (event: T) => void,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function createChangeListeners(options?: { snapshot?: boolean }) {
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void) => registerListener(listeners, listener),
    publish: () => {
      for (const listener of options?.snapshot ? [...listeners] : listeners) {
        listener();
      }
    },
    clear: () => listeners.clear(),
  };
}
