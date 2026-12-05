/** Core preserves each planner-produced page intact, but checkpoints only its text and fallback. */
type PreparedTextPage = {
  plainText: string;
  sourceText: string;
  sourceTextMode: "html" | "markdown";
  literalOnly?: true;
  fallback?: readonly PreparedTextPage[];
};

/** Only the Telegram planner creates these pages; never decoded from authored channelData. */
export type CommandReplyPages = {
  remaining: readonly PreparedTextPage[];
  accepted: number;
  skipped?: number;
  transcriptMessageId?: string;
  lastMessageId?: string;
};

export type PreparedTextPart = {
  page: Omit<PreparedTextPage, "fallback">;
  remainingCount: number;
  accepted: number;
  skipped: number;
  transcriptMessageId?: string;
};

export type PreparedTextOutcome<Result> =
  | { kind: "sent"; result: Result; afterCheckpoint?: () => Promise<void> }
  | { kind: "expand" | "skip" };

export type PreparedTextSender<Result> = (
  part: PreparedTextPart,
) => Promise<PreparedTextOutcome<Result>>;
