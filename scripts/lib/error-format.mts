export class CliArgumentError extends Error {
  override name = "CliArgumentError";
}

export function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name || "Error";
  }
  return String(error);
}

export function formatErrorMessageWithCauses(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (current !== undefined && !seen.has(current) && messages.length < 8) {
    seen.add(current);
    messages.push(formatErrorMessage(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return messages.join("\nCaused by: ");
}

export function coerceErrorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

export function toStringifiedError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

export function toErrorObject(value: unknown, fallbackMessage: string): Error {
  if (value instanceof Error) {
    return value;
  }
  if (typeof value === "string") {
    return new Error(value);
  }
  const error = new Error(fallbackMessage, { cause: value });
  if ((typeof value === "object" && value !== null) || typeof value === "function") {
    Object.assign(error, value);
  }
  return error;
}
