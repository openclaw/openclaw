import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants, fsyncSync, openSync, unlinkSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  headerLimit,
  readBounded,
  receiptName,
  writerClosureName,
} from "./crabbox-staging-metadata.mts";
import {
  writerOwnerStatus,
  writerStdio,
  type WriterExit,
  type WriterStart,
} from "./crabbox-staging-writer.mts";
import { finalizeManagedChild } from "./lib/managed-child-process.mts";

const rootFd = openSync("/proc/self/fd/3", constants.O_RDONLY | constants.O_DIRECTORY);
closeSync(3);
const directory = "/proc/self/fd/" + rootFd;

function admitted(generation: string) {
  try {
    const receipt = JSON.parse(
      readBounded(directory + "/" + receiptName, headerLimit).toString("utf8"),
    );
    return receipt.users === "admitted" && receipt.writerGeneration === generation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    return false;
  }
}

function attestClosure(generation: string) {
  const path = directory + "/" + writerClosureName(generation);
  const fd = openSync(path, "wx", 0o600);
  try {
    fsyncSync(fd);
    fsyncSync(rootFd);
  } catch (error) {
    unlinkSync(path);
    throw error;
  } finally {
    closeSync(fd);
  }
}

async function ownWriter() {
  const [generation, graceArg, packageHook] = process.argv.slice(2);
  if (!process.send || !generation || !/^[a-f0-9-]{36}$/u.test(generation)) {
    throw new Error("Missing private staging writer admission");
  }
  if (packageHook) {
    await import(packageHook);
  }
  const { acquireLinuxChildSubreaper } =
    await import("../src/process/supervisor/linux-child-subreaper.ts");
  const tree = acquireLinuxChildSubreaper();
  const graceMs = Number(graceArg);
  const stop = new AbortController();
  let stopSignal: NodeJS.Signals | undefined;
  let cancelDeadline: number | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let group: Promise<string | void> | undefined;
  let signaledGroup: number | undefined;
  const finalizeGroup = (root: ReturnType<typeof spawn>, signal?: NodeJS.Signals) =>
    (group ??= finalizeManagedChild(root, signal, {
      platform: "linux",
      runTaskkill: spawnSync,
      forceKillDelayMs: graceMs,
      drainTimeoutMs: graceMs,
      onProcessGroupSignal: (deliveredSignal) => {
        if (deliveredSignal !== "SIGKILL") {
          signaledGroup = root.pid;
        }
      },
      stopControl: {
        signal: stop.signal,
        getRequest: () =>
          stopSignal
            ? { signal: stopSignal, forceKillDelayMs: graceMs, forceKillOnLeaderExit: false }
            : undefined,
      },
    }).catch((error: unknown) => (error instanceof Error ? error.message : String(error))));
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      if (stopSignal === undefined) {
        cancelDeadline ??= performance.now() + graceMs;
        stopSignal = signal;
        stop.abort();
        if (child) {
          void finalizeGroup(child, signal);
        }
      }
    });
  }
  const launch = await new Promise<WriterStart | undefined>((resolve) => {
    process.once("message", resolve);
    process.once("disconnect", () => resolve(undefined));
    process.send!("ready", (error) => {
      if (error) {
        resolve(undefined);
      }
    });
  });
  if (!admitted(generation)) {
    if (launch) {
      throw new Error("Staging writer generation was not admitted");
    }
    return writerOwnerStatus.unverified;
  }
  if (launch && cancelDeadline === undefined) {
    const root = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      detached: true,
      env: launch.env,
      stdio: [...writerStdio],
    });
    child = root;
    for (const fd of writerStdio) {
      closeSync(fd);
    }
    if (root.pid) {
      tree.retainSpawnedChild(root.pid, root);
    }
    const outcome = await new Promise<WriterExit>((resolve) => {
      root.once("exit", (code, signal) => resolve({ code, signal }));
      root.once("error", (error) => {
        console.error("[crabbox] failed to execute staging writer: " + error.message);
        resolve({ code: 2, signal: null });
      });
    });
    if (process.connected) {
      process.send(outcome, () => {});
      if (outcome.code !== 0 || outcome.signal) {
        cancelDeadline ??= performance.now() + graceMs;
        void finalizeGroup(root, outcome.signal ?? undefined);
      }
    }
  }
  while (
    !tree.drain(
      cancelDeadline === undefined
        ? undefined
        : performance.now() >= cancelDeadline
          ? "SIGKILL"
          : "SIGTERM",
      stopSignal === undefined ? child?.pid : signaledGroup,
    )
  ) {
    await delay(process.connected || cancelDeadline !== undefined ? 20 : 1_000);
  }
  const error = await group;
  if (error !== undefined) {
    console.error("[crabbox] child cleanup failed: " + error);
  }
  attestClosure(generation);
  return error === undefined ? writerOwnerStatus.closed : writerOwnerStatus.groupFailed;
}

try {
  process.exitCode = await ownWriter();
} catch (error) {
  console.error("[crabbox] staging writer ownership failed: " + (error as Error).message);
  process.exitCode = writerOwnerStatus.unverified;
} finally {
  closeSync(rootFd);
  if (process.connected) {
    process.disconnect?.();
  }
}
