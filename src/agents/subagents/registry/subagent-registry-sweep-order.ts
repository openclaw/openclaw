import { getSubagentSweepRuns } from "./subagent-registry-memory.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export function orderSubagentSweepEntries(runs: Map<string, SubagentRunRecord>, now: number) {
  const phases: Array<Array<[string, SubagentRunRecord]>> = Array.from({ length: 2 }, () => []);
  for (const entry of getSubagentSweepRuns(runs, now)) {
    const runId = entry.runId;
    const phase = entry.killReconciliation ? 0 : 1;
    phases[phase]!.push([runId, entry]);
  }
  return phases.flat();
}
