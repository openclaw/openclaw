export function throwIfCodexThreadLifecycleAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw codexThreadLifecycleAbortError(signal);
  }
}

// Converts an aborted lifecycle signal into the error its caller observes.
export function codexThreadLifecycleAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error(
    typeof reason === "string" && reason.length > 0
      ? reason
      : "codex app-server thread lifecycle aborted",
  );
  error.name = "AbortError";
  return error;
}
