const ownedTranscriptRoots = new WeakSet<object>();

export function isOwnedTranscriptPayload(value: object): boolean {
  return ownedTranscriptRoots.has(value);
}

export function markOwnedTranscriptPayload(value: object): void {
  ownedTranscriptRoots.add(value);
}

export function cloneTranscriptEnvelope<T extends object>(value: T): T {
  if (isOwnedTranscriptPayload(value)) {
    for (const child of Object.values(value)) {
      if (child && typeof child === "object") {
        markOwnedTranscriptPayload(child);
      }
    }
  }
  return { ...value };
}
