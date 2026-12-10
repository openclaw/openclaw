// Keep the gateway's dynamic boundary separate from the CLI runtime, which
// also owns a static session-backfill import for command execution.
export { executeSessionBackfillBatch, runSessionBackfill } from "./session-backfill.js";
