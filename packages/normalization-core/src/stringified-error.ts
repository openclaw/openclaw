export function toStringifiedError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}
