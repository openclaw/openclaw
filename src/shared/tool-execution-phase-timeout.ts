import { AsyncContext } from "./async-context.js";

type TimeoutUpdate = (timeoutMs: number | undefined) => void;
type Scope = {
  toolCallId: string;
  update: TimeoutUpdate;
  phases: Map<symbol, number>;
  active: boolean;
};

const scope = new AsyncContext<Scope>(Symbol.for("openclaw.toolExecutionPhaseTimeout"));

export function runWithToolExecutionPhaseTimeouts<T>(
  toolCallId: string,
  update: TimeoutUpdate | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (!update) {
    return scope.run(undefined, run);
  }
  const current: Scope = { toolCallId, update, phases: new Map(), active: true };
  return scope.run(current, async () => {
    try {
      return await run();
    } finally {
      current.active = false;
      current.phases.clear();
    }
  });
}

function publishPhaseTimeout(current: Scope): void {
  const deadlines = [...current.phases.values()];
  current.update(
    deadlines.length ? Math.max(0, Math.max(...deadlines) - performance.now()) : undefined,
  );
}

export function enterToolExecutionPhaseTimeout(timeoutMs: number, toolCallId?: string): Disposable {
  const current = scope.getStore();
  if (
    !current?.active ||
    (toolCallId !== undefined && current.toolCallId !== toolCallId) ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs < 0
  ) {
    return { [Symbol.dispose]() {} };
  }
  const phase = Symbol("tool-execution-phase");
  current.phases.set(phase, performance.now() + timeoutMs);
  publishPhaseTimeout(current);
  return {
    [Symbol.dispose]() {
      if (current.active && current.phases.delete(phase)) {
        publishPhaseTimeout(current);
      }
    },
  };
}
