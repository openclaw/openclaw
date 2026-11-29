import { hasAcceptedSessionSpawn } from "../accepted-session-spawn.js";
import type { CliOutput } from "../cli-output-contracts.js";
import { recordModelFallbackStop } from "../failover-error.js";

// A turn that ends without a final answer cannot authorize replaying the tool effects it completed.
export function stopFallbackAfterToolEffects(
  error: unknown,
  output: Pick<CliOutput, "toolSummary" | "acceptedSessionSpawns">,
): void {
  const completedToolEffects =
    (output.toolSummary?.calls ?? 0) > 0 || hasAcceptedSessionSpawn(output.acceptedSessionSpawns);
  if (completedToolEffects && error instanceof Error) {
    recordModelFallbackStop(error);
  }
}
