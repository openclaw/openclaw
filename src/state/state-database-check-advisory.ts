import fs from "node:fs";
import { currentStateDatabaseSealSchema } from "./openclaw-database-seal-schema.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
import type { DatabaseTarget } from "./state-upgrade-databases.js";

export function describeStateDatabaseCheck(targets: DatabaseTarget[]) {
  const state = targets.find((target) => target.kind === "state" && target.engine === "sqlite");
  if (!state) {
    return undefined;
  }
  const { schema, additivePredecessor } = currentStateDatabaseSealSchema();
  return {
    schema,
    additivePredecessor: additivePredecessor?.before,
    bytes:
      (fs.statSync(state.path, { throwIfNoEntry: false })?.size ?? 0) +
      (fs.statSync(`${state.path}-wal`, { throwIfNoEntry: false })?.size ?? 0),
    fullCheck: state.version >= OPENCLAW_STATE_SCHEMA_VERSION,
  };
}

export function forecastStateDatabaseCheck(state: ReturnType<typeof describeStateDatabaseCheck>) {
  const { schema } = currentStateDatabaseSealSchema();
  if (!state?.bytes || (state.fullCheck && state.schema === schema)) {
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
