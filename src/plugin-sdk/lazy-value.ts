type LazyValue<T> = T | (() => T);

export function createCachedLazyValueGetter<T>(value: LazyValue<T>): () => T {
  let resolved = false;
  let cached!: T;

  return () => {
    if (!resolved) {
      cached = typeof value === "function" ? (value as () => T)() : value;
      resolved = true;
    }
    return cached;
  };
}
