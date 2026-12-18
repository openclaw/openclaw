import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type LifecycleWriteCustodyPhase = "migration" | "backup" | "session-transcript";

const owners = resolveGlobalSingleton(
  Symbol.for("openclaw.lifecycleWriteCustody"),
  () => new Map<LifecycleWriteCustodyPhase, { count: number }>(),
);

export function beginLifecycleWriteCustody(
  phase: LifecycleWriteCustodyPhase,
): (failure?: unknown) => void {
  const owner = owners.get(phase) ?? { count: 0 };
  owner.count++;
  owners.set(phase, owner);
  let released = false;
  return (failure) => {
    if (released || hasCommandProcessCleanupError(failure)) {
      return;
    }
    released = true;
    if (--owner.count === 0) {
      owners.delete(phase);
    }
  };
}

export function readLifecycleWriteCustody(): Array<{
  phase: LifecycleWriteCustodyPhase;
  count: number;
}> {
  return [...owners]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([phase, { count }]) => ({ phase, count }));
}
