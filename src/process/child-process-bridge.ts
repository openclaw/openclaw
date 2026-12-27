import type { ChildProcess } from "node:child_process";
import process from "node:process";

const defaultSignals: NodeJS.Signals[] =
  process.platform === "win32"
    ? ["SIGTERM", "SIGINT", "SIGBREAK"]
    : ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"];

export function attachChildProcessBridge(
  child: ChildProcess,
  onSignal?: (signal: NodeJS.Signals) => void,
  forward: (signal: NodeJS.Signals) => void = (signal) => {
    child.kill(signal);
  },
): { detach: () => void } {
  const listeners = new Map<NodeJS.Signals, () => void>();
  let childExited = false;
  for (const signal of defaultSignals) {
    const listener = (): void => {
      if (childExited) {
        return;
      }
      onSignal?.(signal);
      try {
        forward(signal);
      } catch {}
    };
    try {
      process.on(signal, listener);
      listeners.set(signal, listener);
    } catch {}
  }

  const detach = (): void => {
    for (const [signal, listener] of listeners) {
      process.off(signal, listener);
    }
    listeners.clear();
  };

  child.once("exit", () => {
    childExited = true;
  });
  child.once("close", detach);

  return { detach };
}
