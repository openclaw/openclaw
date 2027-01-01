import { AsyncLocalStorage } from "node:async_hooks";

const observer = new AsyncLocalStorage<() => void>();

export function withProxyDispatchObserver<T>(onProxy: () => void, run: () => T): T {
  return observer.run(onProxy, run);
}

export function observeProxyDispatch(): void {
  observer.getStore()?.();
}
