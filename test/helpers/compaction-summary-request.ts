import { CHECKPOINT_INSTRUCTION_MARKER } from "../../src/agents/sessions/compaction/checkpoint.js";

export function isCompactionSummaryRequest(raw: string): boolean {
  return raw.includes(CHECKPOINT_INSTRUCTION_MARKER);
}
