export const forkOrigin = (sessionKey: string, sessionId: string) => ({
  sessionKey,
  sessionId,
  conversationScope: { channel: "slack", kind: "channel", id: "c1" },
});
