import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
const invocation = resolveGlobalSingleton(
  Symbol.for("openclaw.toolOperationInvocation"),
  () => new AsyncLocalStorage<ReadonlySet<string>>(),
);
export function isToolOperationAdmitted(name: string): boolean {
  return invocation.getStore()?.has(name) ?? true;
}
export function withToolOperationCap<T>(cap: ReadonlySet<string>, fn: () => T): T {
  const outer = invocation.getStore();
  return invocation.run(outer ? new Set([...cap].filter((id) => outer.has(id))) : cap, fn);
}
