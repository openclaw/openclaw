/** Builds recovery instructions while preserving the existing session mapping. */
export function buildContextOverflowRecoveryText(): string {
  return (
    "⚠️ Auto-compaction could not recover this turn. I kept this conversation mapped to the current session." +
    "\n\nSwitch to a model with a larger context window before sending another message."
  );
}
