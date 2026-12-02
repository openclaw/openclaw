/** Tool results whose call, as observed by local routes, only read an existing page. */
const confirmedReads = new WeakSet<object>();

export function recordBrowserRead<T extends object>(result: T, confirmed: boolean): T {
  if (confirmed) {
    confirmedReads.add(result);
  }
  return result;
}

export function consumeConfirmedBrowserRead(result: object): boolean {
  return confirmedReads.delete(result);
}
