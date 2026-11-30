import { decodeCliRecords, isClaudeSubagentRecord } from "./cli-output-records.js";

/** Find the synthetic summary immediately following the latest confirmed native boundary. */
export function readClaudeCompactionResumeCheckpoint(stdout: string) {
  let afterBoundary = false;
  let checkpoint: { sessionId: string; resumeCheckpointId: string } | undefined;
  for (const line of stdout.split("\n")) {
    if (!afterBoundary && !line.includes("compact_boundary")) {
      continue;
    }
    for (const record of decodeCliRecords(line)) {
      if (isClaudeSubagentRecord(record)) {
        continue;
      }
      const sessionId = typeof record.session_id === "string" ? record.session_id : undefined;
      const id = typeof record.uuid === "string" ? record.uuid.trim() : undefined;
      if (
        afterBoundary &&
        sessionId &&
        id &&
        record.type === "user" &&
        record.isSynthetic === true &&
        record.isReplay === false
      ) {
        checkpoint = { sessionId, resumeCheckpointId: id };
      }
      afterBoundary = record.type === "system" && record.subtype === "compact_boundary";
      if (afterBoundary) {
        checkpoint = undefined;
      }
    }
  }
  return checkpoint;
}
