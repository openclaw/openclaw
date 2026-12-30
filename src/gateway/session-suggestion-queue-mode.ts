export function sessionSuggestionQueueMode(resolution: unknown): "steer" | "followup" | undefined {
  switch (resolution) {
    case "send":
      return "steer";
    case "queue":
      return "followup";
    default:
      return undefined;
  }
}
