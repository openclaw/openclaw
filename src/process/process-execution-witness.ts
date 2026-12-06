import { resolveGlobalSingleton } from "../shared/global-singleton.js";

// Runtime chunks share one execution history. Unknown descendant custody stays
// unknown for this process lifetime; a later idle root is not proof of extinction.
const execution = resolveGlobalSingleton(Symbol.for("openclaw.processExecutionWitness"), () => ({
  generation: {},
  active: 0,
  unknown: false,
}));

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
  execution.generation = {};
  execution.active++;
  return (extinctionKnown) => {
    execution.active--;
    execution.unknown ||= !extinctionKnown;
  };
}

/** Unscoped commands have no owner that can certify their descendants have settled. */
export function recordUnobservedProcessExecution(): void {
  execution.generation = {};
  execution.unknown = true;
}
