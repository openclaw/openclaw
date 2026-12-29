export function ownDataValue(value: unknown, key: PropertyKey): unknown {
  return value && typeof value === "object"
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;
}

export function providerAttemptList(envelope: unknown): unknown {
  return (
    ownDataValue(ownDataValue(envelope, "error"), "attempts") ?? ownDataValue(envelope, "attempts")
  );
}

export function lastProviderAttempt(attempts: unknown): unknown {
  return Array.isArray(attempts) && attempts.length
    ? ownDataValue(attempts, String(attempts.length - 1))
    : undefined;
}

export function createProviderAttemptSelector() {
  const histories = new Set<unknown>();
  const selected = new Set<unknown>();
  function select(envelope: unknown, key?: string) {
    if (key === "error" || selected.has(envelope)) {
      return undefined;
    }
    const attempts = providerAttemptList(envelope);
    if (!Array.isArray(attempts)) {
      return undefined;
    }
    histories.add(attempts);
    const last = lastProviderAttempt(attempts);
    selected.add(last);
    return last;
  }
  return { histories, select };
}
