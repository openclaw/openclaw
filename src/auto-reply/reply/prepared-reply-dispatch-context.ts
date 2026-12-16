import { AsyncLocalStorage } from "node:async_hooks";
import type { PreparedReplyDispatchRuntime } from "../../agents/prepared-model-runtime.types.js";

const preparedReplyDispatchRuntime = new AsyncLocalStorage<
  PreparedReplyDispatchRuntime | undefined
>();

export function bindPreparedReplyDispatchRuntime<Args extends unknown[], Result>(
  runtime: PreparedReplyDispatchRuntime | undefined,
  run: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args) => preparedReplyDispatchRuntime.run(runtime, () => run(...args));
}

export function getPreparedReplyDispatchRuntime(): PreparedReplyDispatchRuntime | undefined {
  return preparedReplyDispatchRuntime.getStore();
}
