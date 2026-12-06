import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  writerClosureName,
  writerStdio,
  type WriterExit,
  type WriterMessage,
  type WriterStart,
} from "./crabbox-staging-writer.mts";
import { finalizeManagedChild } from "./lib/managed-child-process.mts";

// The producer passes the opened staging root, not a pathname we could follow
// to a replacement after the producer dies. It is never passed to the writer.
const [generationArg, graceArg, packageHook] = process.argv.slice(2);
const rootFd = openSync("/proc/self/fd/3", constants.O_RDONLY | constants.O_DIRECTORY);
closeSync(3); // Node's reopened descriptor is close-on-exec.
const directory = "/proc/self/fd/" + rootFd;

function admitted(generation: string) {
  let fd: number | undefined;
  try {
    fd = openSync(
      directory + "/staging.json",
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 32 * 1024) {
      return false;
    }
    const receipt = JSON.parse(readFileSync(fd, "utf8"));
    return receipt.users === "admitted" && receipt.writerGeneration === generation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    return false;
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

function attestClosure(generation: string) {
  const path = directory + "/" + writerClosureName(generation);
  // Creation is the only publication step: no partial contents can be read.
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

async function report(message: WriterMessage) {
  if (process.connected) {
    await new Promise<void>((resolve) => {
      process.send!(message, () => resolve());
    });
  }
}

async function reportClosure(generation: string, groupError?: string) {
  try {
    attestClosure(generation);
  } catch (error) {
    console.error("[crabbox] staging settlement receipt failed: " + (error as Error).message);
  }
  await report({ type: "closed", groupError });
}

async function main() {
  const generation = generationArg;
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
  let cancelled: NodeJS.Signals | undefined;
  let stop = (signal: NodeJS.Signals) => {
    cancelled ??= signal;
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => stop(signal));
  }
  const launch = await new Promise<WriterStart | undefined>((resolve) => {
    if (!process.connected) {
      resolve(undefined);
      return;
    }
    process.once("message", resolve);
    process.once("disconnect", () => resolve(undefined));
    process.send!("ready", (error) => {
      if (error) {
        resolve(undefined);
      }
    });
  });
  // A disconnect may occur between the producer's admission write and start.
  // Still attest that empty generation; do not touch a merely prepared copy.
  if (!admitted(generation)) {
    if (!launch) {
      return;
    }
    throw new Error("Staging writer generation was not admitted");
  }
  if (!launch || cancelled) {
    if (tree.drain()) {
      await reportClosure(generation);
    }
    return;
  }
  const child = spawn(launch.command, launch.args, {
    cwd: launch.cwd,
    detached: true,
    env: launch.env,
    stdio: [...writerStdio],
  });
  for (const fd of writerStdio) {
    closeSync(fd);
  }
  if (child.pid) {
    tree.retainSpawnedChild(child.pid, child);
  }
  let groupFinalization: Promise<string | undefined> | undefined;
  const finalizeGroup = (signal?: NodeJS.Signals) =>
    (groupFinalization ??= finalizeManagedChild(child, signal, {
      platform: "linux",
      runTaskkill: spawnSync,
      forceKillDelayMs: graceMs,
      drainTimeoutMs: graceMs,
    }).then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    ));
  let cancelDeadline: number | undefined;
  stop = (signal: NodeJS.Signals) => {
    if (cancelDeadline === undefined) {
      cancelDeadline = performance.now() + graceMs;
      void finalizeGroup(signal);
    }
  };
  const outcome = await new Promise<WriterExit>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", (error) => {
      console.error("[crabbox] failed to execute staging writer: " + error.message);
      resolve({ code: 2, signal: null });
    });
  });
  await report({ type: "exit", ...outcome });
  if (process.connected) {
    void finalizeGroup(outcome.signal ?? undefined);
  }
  // Group cleanup is not authority to signal escaped writers. Without an explicit
  // cancellation, keep reaping passively, including after the wrapper times out.
  while (
    !tree.drain(
      cancelDeadline === undefined
        ? undefined
        : performance.now() >= cancelDeadline
          ? "SIGKILL"
          : "SIGTERM",
    )
  ) {
    await delay(process.connected || cancelDeadline !== undefined ? 20 : 1_000);
  }
  await reportClosure(generation, await groupFinalization);
}

try {
  await main();
} catch (error) {
  console.error("[crabbox] staging writer ownership failed: " + (error as Error).message);
  process.exitCode = 1;
} finally {
  closeSync(rootFd);
  if (process.connected) {
    process.disconnect?.();
  }
}
