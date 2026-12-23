export type ConversationRecallContext = {
  anchorSessionKey: string;
  scope: "same-agent-private";
  corpus: "sessions" | "configured";
};
