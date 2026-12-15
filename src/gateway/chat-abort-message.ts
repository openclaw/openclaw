export function chatAbortMessageKey(runId: string) {
  return `${runId}:assistant`;
}

export function buildChatAbortMessage(runId: string, text: string) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    __openclaw: { runId, idempotencyKey: chatAbortMessageKey(runId) },
  };
}
