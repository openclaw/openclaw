type ActivityListener = (progress: boolean, progressTimeoutMs?: number) => void;
type RawListener = (progress?: boolean, progressTimeoutMs?: number) => void;
const requestActivityListeners = new WeakMap<AbortSignal, Map<ActivityListener, RawListener>>();

export function notifyLlmRequestActivity(
  signal: AbortSignal | undefined,
  progress?: boolean,
  progressTimeoutMs?: number,
): void {
  if (!signal) {
    return;
  }
  for (const listener of requestActivityListeners.get(signal)?.values() ?? []) {
    listener(progress, progressTimeoutMs);
  }
}

export function onLlmRequestActivity(signal: AbortSignal, listener: ActivityListener): () => void {
  return subscribe(signal, (progress, timeout) => listener(progress ?? true, timeout), listener);
}

export function onLlmRequestProgress(signal: AbortSignal, listener: () => void): () => void {
  return subscribe(signal, (progress) => {
    if (progress) {
      listener();
    }
  });
}

function subscribe(signal: AbortSignal, listener: RawListener, key: ActivityListener = listener) {
  const listeners =
    requestActivityListeners.get(signal) ?? new Map<ActivityListener, RawListener>();
  const registered = listeners.get(key) ?? listener;
  listeners.set(key, registered);
  requestActivityListeners.set(signal, listeners);

  return () => {
    if (listeners.get(key) !== registered) {
      return;
    }
    listeners.delete(key);
    if (listeners.size === 0) {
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
