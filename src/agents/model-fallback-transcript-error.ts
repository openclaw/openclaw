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
