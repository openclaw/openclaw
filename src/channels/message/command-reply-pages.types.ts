/** Core preserves each planner-produced page intact, but checkpoints only its text and fallback. */
type PreparedTextPage = {
  plainText: string;
  sourceText: string;
  sourceTextMode: "html" | "markdown";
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
