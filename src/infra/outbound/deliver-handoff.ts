import { formatErrorMessage } from "../errors.js";
import { PlatformMessageNotDispatchedError } from "./deliver-types.js";

export class OutboundHandoffRejectedError extends PlatformMessageNotDispatchedError {
  constructor(cause: unknown) {
    super(formatErrorMessage(cause), { cause, retryable: false });
  }
}

export function rejectUnsupportedTextPost(): never {
  throw new OutboundHandoffRejectedError(
    new Error(
      "Run requires direct text delivery in one post. Nothing was posted; shorten the message or omit run.",
    ),
  );
}

export function findOutboundHandoffRejectedError(
  error: unknown,
): OutboundHandoffRejectedError | undefined {
  const seen = new Set<unknown>();
  let current = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    if (current instanceof OutboundHandoffRejectedError) {
      return current;
    }
    seen.add(current);
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

export function assertOutboundHandoffCurrent(assertCurrent: (() => void) | undefined): void {
  try {
    assertCurrent?.();
  } catch (error) {
    if (error instanceof PlatformMessageNotDispatchedError && error.retryable) {
      throw error;
    }
    throw new OutboundHandoffRejectedError(error);
  }
}
