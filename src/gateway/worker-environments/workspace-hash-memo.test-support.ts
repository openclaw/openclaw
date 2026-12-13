import { beforeEach, onTestFinished, vi } from "vitest";
import * as runtimeWorker from "../../infra/runtime-worker-url.js";

const workerExecArgv = runtimeWorker.resolveRuntimeWorkerThreadExecArgv;

export function useAgedWorkspaceHashClock(): void {
  beforeEach(() => {
    const clock = `data:text/javascript,Date.now=()=>${Date.now() + 60_000};`;
    const spy = vi
      .spyOn(runtimeWorker, "resolveRuntimeWorkerThreadExecArgv")
      .mockImplementation((...args) => [...workerExecArgv(...args), "--import", clock]);
    onTestFinished(() => spy.mockRestore());
  });
}
