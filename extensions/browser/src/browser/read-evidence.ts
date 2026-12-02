/** Tool results whose call, as observed by local routes, only read an existing page. */
const confirmedReads = new WeakSet<object>();

export function recordBrowserRead<T extends object>(result: T, confirmed: boolean): T {
  if (confirmed) {
    confirmedReads.add(result);
  }
  return result;
}

export function isConfirmedBrowserRead(result: unknown): boolean {
  return typeof result === "object" && result !== null && confirmedReads.has(result);
}
