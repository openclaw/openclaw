import type { InternalToolExecutionPreparer } from "../../packages/agent-core/src/internal-hooks.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { AgentToolResult } from "./runtime/index.js";

const INTERNAL_EXECUTION_CONTROL = Symbol("openclawInternalExecutionControl");

type InternalExecutionControl = {
  [INTERNAL_EXECUTION_CONTROL]: true;
  ready: Promise<{ args: unknown; unadjustedArgs?: unknown }>;
  pause: (
    args: unknown,
    unadjustedArgs?: unknown,
  ) => Promise<{ launch: boolean; start?: () => void }>;
  launch: (start?: () => void) => void;
  dispose: () => void;
};

export function readInternalExecutionControl(value: unknown): InternalExecutionControl | undefined {
  return value &&
    typeof value === "object" &&
    (value as Partial<InternalExecutionControl>)[INTERNAL_EXECUTION_CONTROL] === true
    ? (value as InternalExecutionControl)
    : undefined;
}

export function createInternalExecutionPreparer(
  startExecution: (
    params: Parameters<InternalToolExecutionPreparer>[0],
    control: InternalExecutionControl,
  ) => Promise<AgentToolResult<unknown>>,
): InternalToolExecutionPreparer {
  return async (params) => {
    const ready = createDeferredCore<{ args: unknown; unadjustedArgs?: unknown }>();
    const decision = createDeferredCore<{ launch: boolean; start?: () => void }>();
    const control: InternalExecutionControl = {
      [INTERNAL_EXECUTION_CONTROL]: true,
      ready: ready.promise,
      pause: (...paused) => {
        ready.resolve(
          paused.length > 1 ? { args: paused[0], unadjustedArgs: paused[1] } : { args: paused[0] },
        );
        return decision.promise;
      },
      launch: (start) => decision.resolve({ launch: true, start }),
      dispose: () => decision.resolve({ launch: false }),
    };
    const execution = startExecution(params, control);
    const settled = await Promise.race([
      control.ready.then((paused) => ({ kind: "ready" as const, ...paused })),
      execution.then(
        (result) => ({ kind: "result" as const, result }),
        (error: unknown) => ({ kind: "error" as const, error }),
      ),
    ]);
    if (settled.kind !== "ready") {
      return {
        kind: "immediate",
        outcome:
          settled.kind === "result"
            ? { kind: "result", result: settled.result, isError: false }
            : { kind: "error", error: settled.error },
        dispose() {},
      };
    }
    let disposed = false;
    return {
      kind: "ready",
      args: settled.args,
      ...("unadjustedArgs" in settled ? { unadjustedArgs: settled.unadjustedArgs } : {}),
      execute(start) {
        if (!disposed) {
          control.launch(start);
        }
        return execution;
      },
      dispose() {
        if (!disposed) {
          disposed = true;
          control.dispose();
          void execution.catch(() => undefined);
        }
      },
    };
  };
}
