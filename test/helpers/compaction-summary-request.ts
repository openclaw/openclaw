import { CHECKPOINT_INSTRUCTION_MARKER } from "../../src/agents/sessions/compaction/checkpoint.test-support.js";

/** Whether a provider request body is a compaction checkpoint request, warm or cold. */
export function isCompactionSummaryRequest(raw: string): boolean {
  return raw.includes(CHECKPOINT_INSTRUCTION_MARKER);
}
