import { fork, type ChildProcess } from "node:child_process";
import type {
  FsSafeWorkspaceObservationCommand,
  FsSafeWorkspaceObservationReply,
} from "./fs-safe-copy-worker-contract.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerEnv,
  resolveRuntimeWorkerUrl,
} from "./runtime-worker-url.js";

type Probe = Extract<FsSafeWorkspaceObservationCommand, { type: "probe-workspace-file" }>;
type Reply = Extract<FsSafeWorkspaceObservationReply, { type: "probe-workspace-file" }>;

let reader: ChildProcess | undefined;
let busy = false;

function startReader() {
  const url = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.fsSafeCopy);
  const child = fork(url, ["--workspace-file-probe"], {
    execArgv: resolveRuntimeWorkerArgv(url).slice(0, -1),
    env: resolveRuntimeWorkerEnv(url, process.env),
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  child.on("error", () => {
    child.kill("SIGKILL");
  });
  child.once("close", () => {
    if (reader === child) {
      reader = undefined;
    }
  });
  return child;
}

export async function probeInSeparateProcess(command: Probe): Promise<Reply> {
  const retry: Reply = { type: command.type, retryable: true };
  const remaining =
    command.deadline === undefined
      ? 5000
      : command.deadline - (performance.timeOrigin + performance.now());
  if (busy || remaining <= 0 || !Number.isFinite(remaining)) {
    return retry;
  }
  busy = true;
  try {
    const child = (reader ??= startReader());
    if (!child.connected || child.killed) {
      return retry;
    }
    child.ref();
    child.channel?.ref();
    return await new Promise<Reply>((resolve) => {
      const finish = (reply: Reply) => {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", fail);
        child.off("error", fail);
        if (reply.retryable) {
          child.kill("SIGKILL");
        }
        child.channel?.unref();
        child.unref();
        resolve(reply);
      };
      const fail = () => finish(retry);
      const onMessage = (reply: Reply) => finish(reply?.type === command.type ? reply : retry);
      const timer = setTimeout(fail, remaining);
      child.once("exit", fail);
      child.once("error", fail);
      child.once("message", onMessage);
      try {
        child.send(command);
      } catch {
        fail();
      }
    });
  } catch {
    return retry;
  } finally {
    busy = false;
  }
}
