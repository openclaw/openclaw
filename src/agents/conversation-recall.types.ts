export type ConversationRecallContext = {
  anchorSessionKey: string;
  scope: "same-agent-private" | "same-agent" | "conversation";
  /** Product-only recall searches sessions; advanced recall keeps configured corpora. */
  corpus: "sessions" | "configured";
};
