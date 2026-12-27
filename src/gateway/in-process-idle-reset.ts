import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type IdleSessionReset = Readonly<{
  onBusy: () => void;
  onCommitted: () => void;
}>;

const resets = resolveGlobalSingleton<WeakMap<object, IdleSessionReset>>(
  Symbol.for("openclaw.inProcessIdleSessionResets"),
  () => new WeakMap(),
);

export function bindInProcessIdleSessionReset<T extends object>(
  params: T,
  reset: IdleSessionReset,
): T {
  resets.set(params, reset);
  return params;
}

export function readInProcessIdleSessionReset(params: object): IdleSessionReset | undefined {
  return resets.get(params);
}
