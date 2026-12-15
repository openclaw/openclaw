import { registerProcessExitCleanup } from "../infra/process-exit-cleanup.js";
import { loggingState } from "../logging/state.js";

export function registerProcessExitLeaseCleanup(cleanup: () => void): () => void {
  return registerProcessExitCleanup(() => {
    const previousForceConsoleToStderr = loggingState.forceConsoleToStderr;
    loggingState.forceConsoleToStderr = true;
    try {
      cleanup();
    } finally {
      loggingState.forceConsoleToStderr = previousForceConsoleToStderr;
    }
  });
}
