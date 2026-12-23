import { AsyncLocalStorage } from "node:async_hooks";

type SearchPhase = "visibilityMs" | "admissionMs" | "workerMs" | "indexStatusMs";

export const sessionSearchTiming = new AsyncLocalStorage<Partial<Record<SearchPhase, number>>>();

export function startSessionSearchPhase(phase: SearchPhase): () => void {
  const timing = sessionSearchTiming.getStore();
  if (!timing) {
    return () => {};
  }
  const started = performance.now();
  return () => {
    timing[phase] = (timing[phase] ?? 0) + performance.now() - started;
  };
}

export async function measureSessionSearchPhase<T>(
  phase: SearchPhase,
  run: () => Promise<T>,
): Promise<T> {
  const finish = startSessionSearchPhase(phase);
  try {
    return await run();
  } finally {
    finish();
  }
}
