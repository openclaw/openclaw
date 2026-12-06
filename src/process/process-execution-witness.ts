import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

// Runtime chunks share one execution history. Unknown descendant custody stays
// unknown for this process lifetime; a later idle root is not proof of extinction.
const execution = resolveGlobalSingleton(Symbol.for("openclaw.processExecutionWitness"), () => ({
  generation: {},
  active: 0,
  unknown: false,
  workspaceNeutral: new AsyncLocalStorage<boolean>(),
}));

/** Only owners of probes or runtime-only commands without workspace effects may opt out. */
export function withWorkspaceNeutralProcessExecution<T>(run: () => T): T {
  return execution.workspaceNeutral.run(true, run);
}

export function processExecutionWitnessFallbackReason(readyExecution?: object): string | undefined {
  if (execution.unknown) {
    return "unknown process custody";
  }
  if (execution.active !== 0) {
    return "active execution";
  }
  if (!readyExecution) {
    return "READY witness not recorded";
  }
  if (execution.generation !== readyExecution) {
    return "execution since READY";
  }
  return undefined;
}

/** A prepared fact may survive only while no execution has started since it was recorded. */
export function captureIdleProcessExecutionWitness(): object | undefined {
  return execution.active === 0 && !execution.unknown ? execution.generation : undefined;
}

/** Capture the generation inside an owned command scope, before it reads workspace bytes. */
export function currentProcessExecutionGeneration(): object {
  return execution.generation;
}

/** Start before asynchronous launch admission; finish only at the existing cleanup boundary. */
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

/** Unscoped commands have no owner that can certify their descendants have settled. */
export function recordUnobservedProcessExecution(): void {
  if (execution.workspaceNeutral.getStore()) {
    return;
  }
  execution.generation = {};
  execution.unknown = true;
}
