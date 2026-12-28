const trims = new WeakSet<object>();

/** Core only: this trim keeps notices stored after the view loaded. Plugin callers still refuse. */
export function keepLateNotices<T extends object>(options: T): T {
  trims.add(options);
  return options;
}

export function keepsLateNotices(options: object | undefined): boolean {
  return options !== undefined && trims.has(options);
}
