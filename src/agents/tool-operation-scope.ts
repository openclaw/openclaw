import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
// Source-transformed SDKs and the compiled host share this call's cap. The selected
// operation sees the final arguments, including any hook or provider normalization.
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
