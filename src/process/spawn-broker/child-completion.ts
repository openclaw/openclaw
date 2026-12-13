import type { ChildProcess } from "node:child_process";

export function disposeFailedChild(child: ChildProcess | undefined): void {
  if (!child) {
    return;
  }
  child.once("error", () => {});
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
  }
  if (child.connected) {
    child.disconnect();
  }
  for (const stream of child.stdio ?? []) {
    stream?.destroy();
  }
}

export function waitForBrokerChildCompletion(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    let exited = child.exitCode != null || child.signalCode != null;
    let ipcClosed = !child.connected;
    let openPipes = 0;
    const finish = () => {
      if (!exited || !ipcClosed || openPipes !== 0) {
        return;
      }
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
      child.removeListener("disconnect", onDisconnect);
      resolve();
    };
    const onExit = () => {
      exited = true;
      finish();
    };
    const onError = () => {
      if (child.pid === undefined) {
        exited = true;
        ipcClosed = true;
        finish();
      }
    };
    const onDisconnect = () => {
      ipcClosed = true;
      finish();
    };
    child.once("exit", onExit);
    child.on("error", onError);
    child.once("disconnect", onDisconnect);
    for (const stream of child.stdio ?? []) {
      if (!stream || stream.closed) {
        continue;
      }
      openPipes++;
      stream.once("close", () => {
        openPipes--;
        finish();
      });
    }
    finish();
  });
}
