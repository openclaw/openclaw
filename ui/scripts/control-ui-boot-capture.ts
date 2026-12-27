export function deferControlUiBootSpeculation(): void {
  const requestIdle = globalThis.requestIdleCallback.bind(globalThis);
  globalThis.requestIdleCallback = (callback, options) =>
    requestIdle(options?.timeout === undefined ? () => undefined : callback, options);
}
