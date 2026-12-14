type ActivityListener = (progress?: boolean, progressTimeoutMs?: number) => void;
const requestActivityListeners = new WeakMap<AbortSignal, Set<ActivityListener>>();

export function notifyLlmRequestActivity(
  signal: AbortSignal | undefined,
  progress?: boolean,
  progressTimeoutMs?: number,
): void {
  if (!signal) {
    return;
  }
  for (const listener of requestActivityListeners.get(signal) ?? []) {
    listener(progress, progressTimeoutMs);
  }
}

export function onLlmRequestActivity(
  signal: AbortSignal,
  listener: (progress: boolean, progressTimeoutMs?: number) => void,
): () => void {
  return subscribe(signal, (progress, timeout) => listener(progress ?? true, timeout));
}

export function onLlmRequestProgress(signal: AbortSignal, listener: () => void): () => void {
  return subscribe(signal, (progress) => {
    if (progress) {
      listener();
    }
  });
}

function subscribe(signal: AbortSignal, listener: ActivityListener): () => void {
  const listeners = requestActivityListeners.get(signal) ?? new Set<ActivityListener>();
  listeners.add(listener);
  requestActivityListeners.set(signal, listeners);

  return () => {
    if (listeners.delete(listener) && listeners.size === 0) {
      requestActivityListeners.delete(signal);
    }
  };
}

export function composeLlmRequestSignal(
  callerSignal: AbortSignal,
  runSignal: AbortSignal,
): AbortSignal {
  const composedSignal = AbortSignal.any([callerSignal, runSignal]);
  subscribe(composedSignal, (...activity) => {
    if (!composedSignal.aborted) {
      notifyLlmRequestActivity(callerSignal, ...activity);
    }
  });
  return composedSignal;
}
