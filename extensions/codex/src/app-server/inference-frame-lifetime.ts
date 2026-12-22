// The connection retains context cancellation, not the completed model execution.
export function bindFrameLifetime(
  frame: { signal: AbortSignal; contextSignal?: AbortSignal | undefined; release: () => void },
  close: () => void,
) {
  const onAbort = () => close();
  let executionSignal: AbortSignal | undefined = frame.signal;
  let releaseExecution: (() => void) | undefined = frame.release;
  const contextSignal = frame.contextSignal;
  executionSignal.addEventListener("abort", onAbort, { once: true });
  contextSignal?.addEventListener("abort", onAbort, { once: true });
  const releaseModel = () => {
    executionSignal?.removeEventListener("abort", onAbort);
    executionSignal = undefined;
    const release = releaseExecution;
    releaseExecution = undefined;
    release?.();
  };

  const releaseFrame = () => {
    contextSignal?.removeEventListener("abort", onAbort);
    releaseModel();
  };
  return { settleFrame: releaseModel, releaseFrame };
}
