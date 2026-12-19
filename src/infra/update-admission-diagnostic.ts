// Keep custody errors intact: callers rely on the original identity for recovery.
const failures = new WeakMap<object, Producer>();

type Producer = "warm-read" | "live-read" | "source-version" | "private-read" | "driver-conflict";

export function observeUpdateAdmission<T>(producer: Producer, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error !== null && typeof error === "object") {
      failures.set(error, producer);
    }
    throw error;
  }
}

export function updateAdmissionProducer(error: unknown): Producer | undefined {
  return error !== null && typeof error === "object" ? failures.get(error) : undefined;
}
