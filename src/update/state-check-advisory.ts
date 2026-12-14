import { currentStateDatabaseSealSchema } from "../state/openclaw-database-seal-schema.js";
import type { CheckReleaseResult } from "./check-release.js";

export function startupStateCheckWarning(state: NonNullable<CheckReleaseResult["stateDatabase"]>) {
  const { schema } = currentStateDatabaseSealSchema();
  if (!(state.bytes > 0) || (state.fullCheck && schema === state.schema)) {
    return undefined;
  }
  const size = (state.bytes / 1_000_000_000).toFixed(1);
  const seconds = Math.ceil(state.bytes / 300_000_000);
  const check = state.fullCheck ? "a full check of" : "a check of";
  const condition =
    state.fullCheck && schema === state.additivePredecessor
      ? "If OpenClaw cannot reuse the clean-close seal, the next Gateway start"
      : "The next Gateway start";
  return {
    code: "startup-state-database-check",
    message: `${condition} will run ${check} the state database (${size} GB). Allow about ${seconds} seconds at 300 MB/s, plus any time for migrations.`,
  };
}
