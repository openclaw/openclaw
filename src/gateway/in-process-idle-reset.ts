import type { SessionConversation } from "../config/sessions/lifecycle.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

/** Resets one conversation once its chat has no running or waiting work. */
export type IdleSessionReset = Readonly<{
  conversation: SessionConversation;
  onBusy: () => void;
  onSuperseded: () => void;
  onCommitted: (conversation: SessionConversation) => void;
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
