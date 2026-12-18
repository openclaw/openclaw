import type { AgentRunDelegatedAuthority } from "./agent-run-authority.types.js";
import { getAgentRunContext, getAgentRunLifecycleGeneration } from "./agent-run-registry.js";
import type { AgentRunContext } from "./agent-run-registry.types.js";

type OperationalRunInstance = AgentRunDelegatedAuthority["operationalRunInstance"];
type TerminalWriteContext = { run: <T>(write: () => T) => T };
export type AgentRunTerminalWriteWait = {
  stage:
    | "session-lookup"
    | "lifecycle-fifo"
    | "lifecycle-read"
    | "activity-backfill"
    | "lifecycle-write"
    | "failure-notice";
};
type TrackTerminalWrite = (persistence: Promise<void>, wait?: AgentRunTerminalWriteWait) => void;
type TerminalWrites = {
  owner: AgentRunContext;
  instance: OperationalRunInstance;
  pending: Map<Promise<void>, AgentRunTerminalWriteWait | undefined>;
};

const terminalWrites = new WeakMap<AgentRunContext, TerminalWrites>();
const operationalTerminalWrites = new WeakMap<OperationalRunInstance, TerminalWrites>();

function prepareTerminalWrites(owner: AgentRunContext, instance: OperationalRunInstance) {
  let current = terminalWrites.get(owner);
  const retained = operationalTerminalWrites.get(instance);
  if (
    (retained && current !== retained) ||
    (owner.delegatedAuthority && owner.delegatedAuthority.operationalRunInstance !== instance)
  ) {
    throw new Error("Terminal write settlement owner changed");
  }
  if (!current || current.instance !== instance) {
    current = { owner, instance, pending: new Map() };
    terminalWrites.set(owner, current);
  }
  operationalTerminalWrites.set(instance, current);
  return current;
}

export function bindAgentRunTerminalWriteSettlement(instance: OperationalRunInstance): void {
  const owner = getAgentRunContext(instance.runId);
  if (owner) {
    prepareTerminalWrites(owner, instance);
  }
}

function trackTerminalWrite(
  current: TerminalWrites,
  persistence: Promise<void>,
  wait?: AgentRunTerminalWriteWait,
): void {
  current.pending.set(persistence, wait);
  const settled = () => current.pending.delete(persistence);
  void persistence.then(settled, settled);
}

export function readAgentRunTerminalWriteWaits(instance: OperationalRunInstance): string[] {
  const pending = operationalTerminalWrites.get(instance)?.pending;
  const stages = new Set<string>();
  for (const wait of pending?.values() ?? []) {
    stages.add(wait?.stage ?? "unknown");
  }
  return [...stages];
}

export function captureAgentRunTerminalPersistence(
  runId: string,
  owner = getAgentRunContext(runId),
) {
  const writeContext = captureAgentRunTerminalWriteContext(runId, owner);
  const current = owner ? terminalWrites.get(owner) : undefined;
  return {
    writeContext,
    track:
      writeContext?.track ??
      (current
        ? (persistence: Promise<void>, wait?: AgentRunTerminalWriteWait) =>
            trackTerminalWrite(current, persistence, wait)
        : undefined),
  };
}

export type CapturedAgentRunTerminalWriteContext = TerminalWriteContext & {
  assertCurrent: () => void;
  track: TrackTerminalWrite;
};

function captureAgentRunTerminalWriteContext(
  runId: string,
  owner: AgentRunContext | undefined,
): CapturedAgentRunTerminalWriteContext | undefined {
  if (!owner?.lifecycleGeneration) {
    return undefined;
  }
  const refuse = (): never => {
    throw new Error("Terminal write owner changed before commit");
  };
  const authority = owner.delegatedAuthority;
  const current = authority
    ? prepareTerminalWrites(owner, authority.operationalRunInstance)
    : terminalWrites.get(owner);
  if (!current) {
    return undefined;
  }
  const lifecycleGeneration = owner.lifecycleGeneration;
  const captured = current;
  const assertCurrent = () => {
    const currentOwner = getAgentRunContext(runId);
    if (
      getAgentRunLifecycleGeneration() !== lifecycleGeneration ||
      (currentOwner && currentOwner !== owner) ||
      terminalWrites.get(owner) !== captured ||
      (owner.delegatedAuthority &&
        owner.delegatedAuthority.operationalRunInstance !== captured.instance)
    ) {
      refuse();
    }
  };
  return {
    assertCurrent,
    run: (write) => {
      assertCurrent();
      return write();
    },
    track: (persistence, wait) => trackTerminalWrite(captured, persistence, wait),
  };
}

export async function drainAgentRunTerminalWrites(instance: OperationalRunInstance): Promise<void> {
  const current = operationalTerminalWrites.get(instance);
  if (current) {
    while (current.pending.size > 0) {
      await Promise.allSettled(current.pending.keys());
    }
    if (terminalWrites.get(current.owner)?.instance === instance) {
      terminalWrites.delete(current.owner);
    }
    operationalTerminalWrites.delete(instance);
  }
}
