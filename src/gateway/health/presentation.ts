import type { Snapshot } from "../../../packages/gateway-protocol/src/schema/snapshot.js";

export function projectHealthSummary({
  agents: _agents,
  sessions: _sessions,
  ...summary
}: Snapshot["health"]): Snapshot["health"] {
  return summary;
}
