/** Only the local control route can vouch for its observed read. JSON carries no provenance. */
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
