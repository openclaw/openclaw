/** Core retains the transport's frozen page objects. Only their plain text is
 * needed to keep the ordinary (including older-reader) replay payload current. */
export type CommandReplyPage = { plainText: string; fallback?: readonly CommandReplyPage[] };

export type CommandReplyPages = {
  remaining: readonly CommandReplyPage[];
  accepted: number;
  transcriptMessageId?: string;
  lastMessageId?: string;
};

export type CommandPageDelivery = CommandReplyPages & {
  /** A rejected formatted page can expand into several physical plain sends. */
  accept: (messageId: string, fallbackRemaining?: number) => Promise<void>;
  /** Keep the current request error separate from receipts for earlier pages. */
  rejected: (error: unknown) => void;
};
