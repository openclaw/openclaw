const NO_ADMISSION_ENTRIES: ReadonlyMap<never, never> = new Map<never, never>();

export function changedAdmissionEntries<Key, Value>(
  current: ReadonlyMap<Key, Value>,
  previous: ReadonlyMap<Key, Value>,
): ReadonlyMap<Key, Value> {
  if (current === previous) {
    return NO_ADMISSION_ENTRIES;
  }
  const changed = new Map<Key, Value>();
  for (const [key, value] of current) {
    if (previous.get(key) !== value) {
      changed.set(key, value);
    }
  }
  return changed;
}

export function changedAdmissionWriteScopes<Key, Value>(
  current: readonly ReadonlyMap<Key, Value>[],
  previous: readonly ReadonlyMap<Key, Value>[],
): ReadonlyMap<Key, Value> {
  if (current === previous) {
    return NO_ADMISSION_ENTRIES;
  }
  const changed = new Map<Key, Value>();
  current.forEach((bucket, index) => {
    if (bucket !== previous[index]) {
      bucket.forEach((value, key) => {
        if (previous[index]!.get(key) !== value) {
          changed.set(key, value);
        }
      });
    }
  });
  return changed;
}
