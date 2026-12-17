export function pruneMapToMaxSize<K, V>(map: Map<K, V>, maxSize: number): void {
  if (Number.isNaN(maxSize) || maxSize === Number.POSITIVE_INFINITY) {
    return;
  }
  const limit = Math.max(0, Math.floor(maxSize));
  if (limit <= 0) {
    map.clear();
    return;
  }

  for (const key of map.keys()) {
    if (map.size <= limit) {
      break;
    }
    map.delete(key);
  }
}

export function touchBoundedSet(keys: Set<string>, key: string, maxSize: number): void {
  keys.delete(key);
  keys.add(key);
  while (keys.size > maxSize) {
    const oldest = keys.values().next().value;
    if (oldest === undefined) {
      break;
    }
    keys.delete(oldest);
  }
}
