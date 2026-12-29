import type { AgentEventPayload } from "../infra/agent-events.js";

export function isWakeStartEvent(event: Pick<AgentEventPayload, "stream" | "data">): boolean {
  return (
    event.stream === "lifecycle" &&
    event.data.phase === "start" &&
    event.data.continuation !== undefined
  );
}
