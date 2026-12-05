import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import { isAgentRunWaitingForCapacity } from "../../../infra/agent-run-capacity-wait.js";
import { getAgentRunContext } from "../../../infra/agent-run-registry.js";
import { formatDurationCompact } from "../../../infra/format-time/format-duration.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { loadSubagentAnnounceModule } from "./subagent-registry-deps.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { getSubagentRunRuntimeKey } from "./subagent-run-generation.js";
import { isSubagentRunLive } from "./subagent-run-liveness.js";
import { loadSubagentSessionEntry } from "./subagent-session-reconciliation.js";

const QUEUED_NOTICE_MS = 5 * 60_000;
const QUIET_NOTICE_MS = 15 * 60_000;

/** One notice per child run; in memory only, so a restart can repeat it once. */
const noticed = new WeakSet<object>();

function describeRun(entry: SubagentRunRecord): string {
  const name = (entry.label || entry.taskName || entry.task).replace(/\s+/g, " ").trim();
  const shown = truncateWithMarker(name, 140, { marker: "…", reserve: 1, trimEnd: false });
  return `${shown} (run ${entry.runId})`;
}

/** Waiting for its first admission; a started run that re-queues for capacity is not "queued". */
function isQueuedNotStarted(entry: SubagentRunRecord): boolean {
  return (
    isAgentRunWaitingForCapacity(entry.runId) &&
    getAgentRunContext(entry.runId)?.lifecycleStartedAt === undefined
  );
}

/**
 * Tell each requester once about ordinary children that are stuck. The notice uses the
 * completion custody captured at spawn and never stops the child. Collector children have
 * no custody: their parent waits in agents_wait, which reports a stuck collector. A child
 * that outlived a Gateway restart without re-bound custody gets no notice.
 */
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
    const due = isQueuedNotStarted(entry)
      ? now - entry.createdAt >= QUEUED_NOTICE_MS
      : now - (entry.execution.startedAt ?? entry.createdAt) >= QUIET_NOTICE_MS;
    if (!due) {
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
      // A sibling never supplies another spawn's authority: one notice per shared custody.
      const batch = subagentRuns.selectCompletionAuthorityBatch(
        candidates.filter((entry) => !batched.has(getSubagentRunRuntimeKey(entry))),
        anchor,
      );
      batch.forEach((entry) => batched.add(getSubagentRunRuntimeKey(entry)));
      try {
        await subagentRuns.runWithCompletionBatchAuthority(batch, async (authority) => {
          const resolveGatewayContext = getGatewayContextResolver(anchor);
          if (!authority || !resolveGatewayContext) {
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
              continue;
            }
            const startedAt = entry.execution.startedAt ?? entry.createdAt;
            const session = await loadSubagentSessionEntry(entry);
            const quietMs = now - Math.max(startedAt, session?.updatedAt ?? 0);
            if (quietMs >= QUIET_NOTICE_MS) {
              lines.push(
                `- ${describeRun(entry)}: no session activity for ${formatDurationCompact(quietMs)}, running ${formatDurationCompact(now - startedAt)}.`,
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
          const deliver = async () => {
            const delivery = await (
              await loadSubagentAnnounceModule()
            ).deliverSubagentStallNotice({
              requesterSessionKey: first.requesterSessionKey,
              requesterAgentId: first.requesterAgentId,
              requesterOrigin: first.requesterOrigin,
              sourceSessionKey: first.childSessionKey,
              noticeId: `subagent-stall:${first.runId}`,
              text,
              resolveGatewayContext,
            });
            if (!delivery.delivered && delivery.path !== "queued") {
              params.warn("subagent stall notice was not delivered", {
                runId: first.runId,
                reason: delivery.reason,
                error: delivery.error,
              });
            }
          };
          // The requester turn can outlive this tick; the custody scope stays with it.
          params.runDetached(first.runId, "stall notice", () =>
            authority.requesterOrigin ? authority.runWithRequester(deliver) : deliver(),
          );
        });
      } catch (error) {
        batch.forEach((entry) => noticed.add(getSubagentRunRuntimeKey(entry)));
        params.warn("subagent stall notice skipped", { runId: anchor.runId, error });
      }
    }
  }
}
