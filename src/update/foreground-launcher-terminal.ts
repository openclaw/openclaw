import type { ChildProcess } from "node:child_process";
import { resolveSubprocessExitCode } from "../cli/subprocess-exit-code.js";
import { attachChildProcessBridge } from "../process/child-process-bridge.js";

export function followForegroundUpdateLauncher(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) {
    const code = resolveSubprocessExitCode(child.exitCode, child.signalCode);
    return { wait: async () => code, stop: () => {} };
  }
  // Take over liveness before final cleanup closes the original process lifetime.
  child.ref();
  const bridge = attachChildProcessBridge(child);
  const exited = new Promise<number>((resolve) => {
    child.once("close", (code, signal) => resolve(resolveSubprocessExitCode(code, signal)));
  });
  return {
    wait: () => exited,
    stop() {
      bridge.detach();
      try {
        if (child.exitCode === null && child.signalCode === null && !child.killed) {
          child.kill("SIGTERM");
        }
      } finally {
        child.unref();
      }
    },
  };
}
