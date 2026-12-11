export const AGENT_CHAT_ALREADY_STARTED =
  "This conversation has already started. Continue in the chat instead.";

export function isExplicitAgentChatStart(message: string | undefined): boolean {
  const command = message?.trim().toLowerCase();
  return command === "talk to agent" || command === "talk to my agent";
}
