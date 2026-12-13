import type {
  CompactionAccountingFact,
  CompactionAccountingTarget,
} from "../../agents/embedded-agent-runner/run/internal-params.js";
import type { AgentTurnCompaction } from "./agent-runner-execution.types.js";

export function hasSameCompactionWriter(
  previous: CompactionAccountingTarget | undefined,
  current: CompactionAccountingTarget,
): boolean {
  return (
    previous !== undefined &&
    previous.agentId === current.agentId &&
    previous.sessionKey === current.sessionKey &&
    previous.storePath === current.storePath &&
    previous.lifecycleRevision === current.lifecycleRevision &&
    previous.activeWriterRunId === current.activeWriterRunId
  );
}

export function invalidateTurnCompactionContext(compaction: AgentTurnCompaction): void {
  compaction.durable = compaction.durable.map((fact) => ({
    ...fact,
    currentContextSnapshot: { tokens: undefined },
  }));
}

export function recordTurnCompaction(
  compaction: AgentTurnCompaction,
  fact: CompactionAccountingFact,
): void {
  if (fact.count < 0) {
    return;
  }
  compaction.count += fact.count;
  if (fact.kind !== "durable") {
    return;
  }
  const index = compaction.durable.findIndex(({ target }) =>
    hasSameCompactionWriter(target, fact.target),
  );
  const previous = compaction.durable[index];
  if (
    !previous &&
    fact.count === 0 &&
    (compaction.durable.length > 0 || !fact.currentContextSnapshot)
  ) {
    return;
  }
  if (previous) {
    compaction.durable.splice(index, 1);
  }
  compaction.durable.push({
    ...fact,
    count: (previous?.count ?? 0) + fact.count,
    currentContextSnapshot: fact.currentContextSnapshot ?? previous?.currentContextSnapshot,
    hostCompactionCommitted: fact.hostCompactionCommitted || previous?.hostCompactionCommitted,
  });
}
