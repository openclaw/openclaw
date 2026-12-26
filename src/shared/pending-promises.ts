export function createPendingPromiseTracker<Value>(pending: Set<Promise<Value>>) {
  return <T extends Value>(work: Promise<T>): Promise<T> => {
    pending.add(work);
    const settled = () => pending.delete(work);
    void work.then(settled, settled);
    return work;
  };
}

export function createKeyedPendingPromiseTracker<Value>() {
  const pendingByKey = new Map<string, Set<Promise<Value>>>();
  return {
    keys: (): IterableIterator<string> => pendingByKey.keys(),
    pending: (key: string): Promise<Value>[] => [...(pendingByKey.get(key) ?? [])],
    track<T extends Value>(key: string, work: Promise<T>): Promise<T> {
      const pending = pendingByKey.get(key) ?? new Set<Promise<Value>>();
      pendingByKey.set(key, pending.add(work));
      const settled = () => {
        pending.delete(work);
        if (pending.size === 0) {
          pendingByKey.delete(key);
        }
      };
      void work.then(settled, settled);
      return work;
    },
  };
}
