export class TranscriptsSummaryChangedError extends Error {
  constructor() {
    super("Transcript changed while generating notes; summarize it again.");
  }
}

export class TranscriptSessionAmbiguousError extends Error {
  constructor(
    query: string,
    readonly selectors: readonly string[],
  ) {
    super(`multiple transcripts sessions match ${query}; use one of: ${selectors.join(", ")}`);
  }
}

export class TranscriptSessionConflictError extends Error {
  constructor() {
    super("Transcript session ID conflicts with another capture on this date; use a new ID.");
    this.name = "TranscriptSessionConflictError";
  }
}

export class TranscriptLibraryError extends Error {
  constructor(
    readonly type:
      | "transcript_invalid_cursor"
      | "transcript_invalid_filter"
      | "transcript_session_not_found"
      | "transcript_result_too_large"
      | "transcript_export_too_large",
    message: string,
    readonly maxBytes?: number,
  ) {
    super(message);
  }

  toReadFailure() {
    return {
      ok: false as const,
      error: { type: this.type, message: this.message, maxBytes: this.maxBytes },
    };
  }
}
