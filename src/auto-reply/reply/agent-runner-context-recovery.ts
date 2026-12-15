export function buildContextOverflowRecoveryText(): string {
  return (
    "⚠️ Auto-compaction could not recover this turn. This conversation is still using the same session." +
    "\n\nSwitch to a model with a larger context window before sending another message."
  );
}
