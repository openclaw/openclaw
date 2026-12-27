export type ClaudeCliProjectEntry = {
  type?: unknown;
  subtype?: unknown;
  content?: unknown;
  summary?: unknown;
  timestamp?: unknown;
  uuid?: unknown;
  parentUuid?: unknown;
  attachment?: { type?: unknown; hookEvent?: unknown };
  rowSource?: unknown;
  hookText?: unknown;
  hookErrors?: unknown;
  hasOutput?: unknown;
  isSidechain?: unknown;
  isMeta?: unknown;
  isCompactSummary?: unknown;
  isVisibleInTranscriptOnly?: unknown;
  origin?: unknown;
  message?: {
    id?: unknown;
    role?: unknown;
    content?: unknown;
    model?: unknown;
    stop_reason?: unknown;
    usage?: {
      input_tokens?: unknown;
      output_tokens?: unknown;
      cache_read_input_tokens?: unknown;
      cache_creation_input_tokens?: unknown;
    };
  };
};

export type ClaudeHistoryPosition = { offset: number; lines: number };

export type ClaudeHistoryEntryVisitor = (
  entry: ClaudeCliProjectEntry,
  lineNumber: number,
  lineChars: number,
) => void;
