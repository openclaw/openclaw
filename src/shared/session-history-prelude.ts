const SESSION_HISTORY_PRELUDE = Symbol.for("openclaw.sessionHistoryPrelude");

/** Marks target as carried over by a reset if source is, so history limits always keep it. */
export function inheritSessionHistoryPrelude<T extends object>(
  source: object | undefined,
  target: T,
): T {
  if (source && Reflect.get(source, SESSION_HISTORY_PRELUDE)) {
    Object.defineProperty(target, SESSION_HISTORY_PRELUDE, {
      configurable: true,
      enumerable: false,
      value: true,
    });
  }
  return target;
}
