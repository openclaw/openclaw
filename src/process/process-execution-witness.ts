import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const execution = resolveGlobalSingleton(Symbol.for("openclaw.processExecutionWitness"), () => ({
  generation: {},
  active: 0,
  unknown: false,
  workspaceNeutral: new AsyncLocalStorage<boolean>(),
}));

export function withWorkspaceNeutralProcessExecution<T>(run: () => T): T {
  return execution.workspaceNeutral.run(true, run);
}

export function processExecutionWitnessFallbackReason(): string | undefined {
  if (execution.unknown) {
    return "unknown process custody";
  }
  if (execution.active !== 0) {
    return "active execution";
  }
  return undefined;
}

export function captureIdleProcessExecutionWitness(): object | undefined {
  return execution.active === 0 && !execution.unknown ? execution.generation : undefined;
}

export function currentProcessExecutionGeneration(): object {
  return execution.generation;
}

export function beginProcessExecution(): (extinctionKnown: boolean) => void {
  if (execution.workspaceNeutral.getStore()) {
    return () => {};
  }
  execution.generation = {};
  execution.active++;
  return (extinctionKnown) => {
    execution.active--;
    execution.unknown ||= !extinctionKnown;
  };
}

export function recordUnobservedProcessExecution(): void {
  if (execution.workspaceNeutral.getStore()) {
    return;
  }
  execution.generation = {};
  execution.unknown = true;
}
