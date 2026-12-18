import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export type CompactionWatchdog = {
  reset: () => void;
  deadlineAt: number;
};

export const compactionWatchdogs = resolveGlobalSingleton<WeakMap<AbortSignal, CompactionWatchdog>>(
  Symbol.for("openclaw.compactionWatchdogs"),
  () => new WeakMap(),
);
