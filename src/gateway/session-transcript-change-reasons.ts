export const SESSION_TRANSCRIPT_CHANGE_REASONS: ReadonlySet<string> = new Set([
  "send",
  "abort",
  "agent.run.started",
  "agent.input.queued",
  "agent.input.steering",
  "agent.input.queue-status",
  "agent.input.settled",
]);
