import { resolveGlobalSingleton } from "./global-singleton.js";

const asyncHooks =
  typeof process === "undefined" ? undefined : process.getBuiltinModule?.("node:async_hooks");
const detachedAsyncContext = asyncHooks
  ? resolveGlobalSingleton(
      Symbol.for("openclaw.detachedAsyncContext"),
      () => new asyncHooks.AsyncResource("openclaw.detached-async-context"),
    )
  : undefined;

export function runInDetachedAsyncContext<T>(run: () => T): T {
  return detachedAsyncContext ? detachedAsyncContext.runInAsyncScope(run) : run();
}
