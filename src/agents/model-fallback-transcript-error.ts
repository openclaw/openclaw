import { TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE } from "../../packages/agent-core/src/errors.js";

export class TranscriptContinuationUnsupportedError extends Error {
  readonly code = TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE;

  constructor(runtime: string) {
    super(
      `The ${runtime} runtime cannot continue this turn after its completed tool calls, and resending the request could repeat them.`,
    );
    this.name = "TranscriptContinuationUnsupportedError";
  }
}

/**
 * Typed identity that also survives module-boundary copies: a rejection
 * reconstructed through a second copy of this module keeps its stable error
 * code and name but fails a bare `instanceof` check. The code alone is not
 * unique (a same-code role rejection exists), so the name must match too.
 */
export function isTranscriptContinuationUnsupportedError(
  error: unknown,
): error is TranscriptContinuationUnsupportedError {
  if (error instanceof TranscriptContinuationUnsupportedError) {
    return true;
  }
  if (error === null || typeof error !== "object") {
    return false;
  }
  const candidate = error as { code?: unknown; name?: unknown };
  return (
    candidate.code === TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE &&
    candidate.name === "TranscriptContinuationUnsupportedError"
  );
}
