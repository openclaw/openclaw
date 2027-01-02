import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import { isAgentRunWaitingForCapacity } from "../../../infra/agent-run-capacity-wait.js";
import { getAgentRunContext } from "../../../infra/agent-run-registry.js";
import { formatDurationCompact } from "../../../infra/format-time/format-duration.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { deliverSubagentStallNotice } from "../result.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";
import { isSubagentRunLive } from "./subagent-run-liveness.js";

const QUEUED_NOTICE_MS = 5 * 60_000;

const noticed = new WeakSet<object>();

function describeRun(entry: SubagentRunRecord): string {
  const name = (entry.label || entry.taskName || entry.task).replace(/\s+/g, " ").trim();
  const shown = truncateWithMarker(name, 140, { marker: "…", reserve: 1, trimEnd: false });
  return `${shown} (run ${entry.runId})`;
}

function isQueuedNotStarted(entry: SubagentRunRecord): boolean {
  return (
    isAgentRunWaitingForCapacity(entry.runId) &&
    getAgentRunContext(entry.runId)?.lifecycleStartedAt === undefined
  );
}

export async function noticeStalledSubagentRuns(params: {
  runs: Iterable<SubagentRunRecord>;
  now: number;
  runDetached: (runId: string, label: string, run: () => Promise<unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}): Promise<void> {
  const { now } = params;
  const byRequester = new Map<string, SubagentRunRecord[]>();
  for (const entry of params.runs) {
    if (
      entry.collect ||
      entry.killIntent ||
      entry.killReconciliation ||
      noticed.has(getSubagentRunRuntimeKey(entry)) ||
      !isSubagentRunLive(entry)
    ) {
      continue;
    }
    if (!isQueuedNotStarted(entry) || now - entry.createdAt < QUEUED_NOTICE_MS) {
      continue;
    }
    const key = `${entry.requesterAgentId ?? ""}\n${entry.requesterSessionKey}`;
    const group = byRequester.get(key);
    if (group) {
      group.push(entry);
    } else {
      byRequester.set(key, [entry]);
    }
  }
  for (const candidates of byRequester.values()) {
    const batched = new Set<object>();
    for (const anchor of candidates) {
      if (batched.has(getSubagentRunRuntimeKey(anchor))) {
        continue;
      }
      const batch = subagentRuns.selectCompletionAuthorityBatch(
        candidates.filter((entry) => !batched.has(getSubagentRunRuntimeKey(entry))),
        anchor,
      );
      batch.forEach((entry) => batched.add(getSubagentRunRuntimeKey(entry)));
      try {
        await subagentRuns.runWithCompletionBatchAuthority(batch, async (authority) => {
          if (!authority || !getGatewayContextResolver(anchor)) {
            batch.forEach((entry) => noticed.add(getSubagentRunRuntimeKey(entry)));
            return;
          }
          const lines: string[] = [];
          const stalled: SubagentRunRecord[] = [];
          for (const entry of batch) {
            if (isQueuedNotStarted(entry)) {
              lines.push(
                `- ${describeRun(entry)}: queued and not started for ${formatDurationCompact(now - entry.createdAt)}.`,
              );
              stalled.push(entry);
            }
          }
          const [first] = stalled;
          if (!first) {
            return;
          }
          stalled.forEach((entry) => noticed.add(getSubagentRunRuntimeKey(entry)));
          const text = [
            `${stalled.length === 1 ? "A subagent run may be" : `${stalled.length} subagent runs may be`} stalled. Nothing was stopped.`,
            ...lines,
            "Inspect: subagents list. Stop: subagents cancel <runId>. This notice is sent once per run.",
          ].join("\n");
          params.runDetached(first.runId, "stall notice", () =>
            deliverSubagentStallNotice(first, text),
          );
        });
      } catch (error) {
        batch.forEach((entry) => noticed.add(getSubagentRunRuntimeKey(entry)));
        params.warn("subagent stall notice skipped", { runId: anchor.runId, error });
      }
    }
  }
}
