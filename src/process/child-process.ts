import type { ChildProcess } from "node:child_process";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";

export const EXIT_STDIO_GRACE_MS = 100;
export const EXIT_STDIO_MAX_DRAIN_MS = 1_000;

export function hasChildProcessExited(child: ChildProcess): boolean {
  return child.exitCode != null || child.signalCode != null;
}

export function createChildProcessOutputRelease(
  releaseOutput: () => void,
  idleMs = resolveTimeoutMs("process.exit-stdio-grace", EXIT_STDIO_GRACE_MS),
) {
  let idleTimer: NodeJS.Timeout | undefined;
  let releaseTimer: NodeJS.Timeout | undefined;
  let deadlineTimer: NodeJS.Timeout | undefined;
  let disposed = false;

  const cleanup = () => {
    disposed = true;
    clearTimeout(idleTimer);
    clearTimeout(releaseTimer);
    clearTimeout(deadlineTimer);
    deadlineTimer = undefined;
  };
  const release = () => {
    cleanup();
    releaseOutput();
  };
  const scheduleRelease = () => {
    releaseTimer ??= setTimeout(release, 0);
    releaseTimer.unref();
  };
  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    clearTimeout(releaseTimer);
    releaseTimer = undefined;
    idleTimer = setTimeout(scheduleRelease, idleMs);
    idleTimer.unref();
  };
  const onData = () => {
    if (deadlineTimer) {
      armIdleTimer();
    }
  };
  const onExit = () => {
    if (disposed) {
      return;
    }
    deadlineTimer = setTimeout(
      () => {
        deadlineTimer = undefined;
        scheduleRelease();
      },
      resolveTimeoutMs("process.exit-stdio-max-drain", EXIT_STDIO_MAX_DRAIN_MS),
    );
    deadlineTimer.unref();
    armIdleTimer();
  };

  return { onData, onExit, dispose: cleanup };
}

export function releaseChildProcessOutputAfterExit(child: ChildProcess): () => void {
  const release = createChildProcessOutputRelease(() => {
    cleanup();
    child.stdout?.destroy();
    child.stderr?.destroy();
  });
  const { onData, onExit } = release;
  const cleanup = () => {
    release.dispose();
    child.removeListener("exit", onExit);
    child.stdout?.removeListener("data", onData);
    child.stderr?.removeListener("data", onData);
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  if (hasChildProcessExited(child)) {
    onExit();
  } else {
    child.once("exit", onExit);
  }
  return cleanup;
}
