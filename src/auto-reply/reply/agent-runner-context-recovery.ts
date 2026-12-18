export function buildContextOverflowRecoveryText(): string {
  return (
    "⚠️ OpenClaw couldn’t shorten this chat enough to continue. The chat is still in the same session." +
    "\n\nSwitch to a model that can handle more chat history before sending another message."
  );
}
