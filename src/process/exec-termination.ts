import type { ChildProcess } from "node:child_process";
import { constants as osConstants } from "node:os";
import process from "node:process";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { hasErrnoCode } from "../infra/errno.js";
import { getWindowsSystem32ExePath } from "../infra/windows-install-roots.js";
import { getFileLockProcessStartTime } from "../shared/pid-alive.js";
import { sleep } from "../utils/sleep.js";
import { isChildProcessTreeAliveAsync, isProcessGroupGoneByKernel } from "./child-process-tree.js";
import { readCommandProcessStartTime } from "./command-process-identity.js";
import {
  COMMAND_PROCESS_GROUP_EXIT_CONFIRMATION_MS,
  COMMAND_PROCESS_TREE_KILL_GRACE_MS,
  runOutsideCommandProcessScope,
  spawnCommand,
  waitForCommandProcessGroupExit,
} from "./exec-spawn.js";
import { killProcessTree as terminateProcessTree } from "./kill-tree.js";
import { scheduleAdoptedChildZombieReapAfterExit } from "./scoped-child-reaper.js";

const WINDOWS_TASKKILL_TIMEOUT_MS = 5_000;

type TerminationChild = Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "once">;

export function createCommandTerminationController(params: {
  child: TerminationChild;
  spawned?: Promise<number | null | void>;
  cancelController: AbortController;
  baseEnv?: NodeJS.ProcessEnv;
  env?: NodeJS.ProcessEnv;
  processTree?: { mode: "graceful" } | { mode: "force" } | { mode: "attached" };
  killGraceMs: number;
  killSignal?: NodeJS.Signals | number;
  isChildExited: () => boolean;
  isCommandSettled: () => boolean;
}): {
  terminate: () => boolean;
  cancel: () => void;
  settle: () => Promise<"normal" | "cooperative" | "forced" | "uncertain">;
} {
  let processTreeSettlement: Promise<void> | undefined;
  let cleanup: "normal" | "cooperative" | "forced" | "uncertain" = "normal";
  const readOriginalStart = () =>
    params.processTree && params.child.pid && process.platform !== "win32"
      ? readCommandProcessStartTime(params.child.pid, { child: params.child })
      : null;
  const preparation =
    params.spawned ??
    ((process.platform === "linux" || process.platform === "android") && params.processTree
      ? Promise.resolve(undefined)
      : undefined);
  let awaitingSpawn = preparation !== undefined;
  let terminateWhenSpawned = false;
  let originalStart: number | null = null;
  if (!preparation && params.processTree && params.child.pid && process.platform !== "win32") {
    originalStart = getFileLockProcessStartTime(params.child.pid);
  }
  let identityReady: Promise<void> | undefined;
  let windowsTerminationPromise: Promise<void> | undefined;

  const isDirectChildAlive = () =>
    !params.isChildExited() && params.child.exitCode == null && params.child.signalCode == null;
  const spawnTaskkill = async (args: string[]) => {
    try {
      await runOutsideCommandProcessScope(() =>
        spawnCommand([getWindowsSystem32ExePath("taskkill.exe"), ...args], {
          baseEnv: params.baseEnv,
          env: params.env,
          forceKillAfterDelay: resolveTimeoutMs(
            "process.exec-spawn.command-process-tree-kill-grace",
            COMMAND_PROCESS_TREE_KILL_GRACE_MS,
          ),
          reject: false,
          stdio: "ignore",
          timeout: resolveTimeoutMs("process.windows-taskkill", WINDOWS_TASKKILL_TIMEOUT_MS),
        }),
      );
    } catch {}
  };
  const startWindowsTermination = (childPid: number, graceful: boolean): void => {
    const taskkills: Promise<unknown>[] = [];
    windowsTerminationPromise = (async () => {
      if (graceful) {
        taskkills.push(spawnTaskkill(["/PID", String(childPid), "/T"]));
        await sleep(params.killGraceMs);
        if (isDirectChildAlive()) {
          taskkills.push(spawnTaskkill(["/PID", String(childPid), "/T", "/F"]));
        }
      } else {
        taskkills.push(spawnTaskkill(["/PID", String(childPid), "/T", "/F"]));
      }
      await Promise.allSettled(taskkills);
      if (!params.isCommandSettled()) {
        params.cancelController.abort();
      }
    })();
  };

  const terminate = (): boolean => {
    if (awaitingSpawn) {
      terminateWhenSpawned = true;
      if (params.child.pid === undefined || !isDirectChildAlive()) {
        return false;
      }
    }
    const childPid = params.child.pid;
    const directChildAlive = isDirectChildAlive();
    if (process.platform === "win32" && !directChildAlive) {
      return false;
    }
    if (params.processTree && typeof childPid === "number") {
      if (process.platform === "win32") {
        startWindowsTermination(childPid, params.processTree.mode !== "force");
        return true;
      }
      if (params.processTree.mode === "attached") {
        if (processTreeSettlement) {
          return true;
        }
        const tree = directChildAlive
          ? terminateProcessTree(childPid, { detached: false, graceMs: params.killGraceMs })
          : undefined;
        if (!tree) {
          return false;
        }
        const graceEnd = performance.now() + params.killGraceMs;
        processTreeSettlement = (async () => {
          while (!tree.exited()) {
            if (performance.now() >= graceEnd + COMMAND_PROCESS_GROUP_EXIT_CONFIRMATION_MS) {
              cleanup = "uncertain";
              return;
            }
            await sleep(25);
          }
          cleanup = performance.now() < graceEnd ? "cooperative" : "forced";
        })();
        return true;
      }
      const force =
        params.processTree.mode === "force" ||
        params.killSignal === "SIGKILL" ||
        params.killSignal === osConstants.signals.SIGKILL;
      if (processTreeSettlement) {
        return !force;
      }
      const groupAlive = () => isChildProcessTreeAliveAsync({ pid: childPid });
      const forceAndObserve = async () => {
        if (identityReady) {
          await identityReady;
        }
        if (!isDirectChildAlive() && !(await groupAlive())) {
          return;
        }
        const observed = readCommandProcessStartTime(childPid);
        const start = observed instanceof Promise ? await observed : observed;
        if (start !== null && start !== originalStart) {
          cleanup = "uncertain";
          if (isDirectChildAlive()) {
            params.cancelController.abort();
          }
          return;
        }
        if (!isDirectChildAlive() && isProcessGroupGoneByKernel(childPid)) {
          return;
        }
        cleanup = "forced";
        terminateProcessTree(childPid, { force: true, detached: true });
        scheduleAdoptedChildZombieReapAfterExit(params.child, true);
        cleanup =
          (await waitForCommandProcessGroupExit(childPid, async () => {
            const current = await readCommandProcessStartTime(childPid);
            return current === null || current === originalStart;
          })) === "exited"
            ? "forced"
            : "uncertain";
      };
      if (!directChildAlive && isProcessGroupGoneByKernel(childPid)) {
        return false;
      }
      processTreeSettlement = (async () => {
        if (force) {
          await forceAndObserve();
          return;
        }
        if (!isDirectChildAlive()) {
          if (identityReady) {
            await identityReady;
          }
          if (!(await groupAlive())) {
            return;
          }
          const start = await readCommandProcessStartTime(childPid);
          if (start !== null && start !== originalStart) {
            cleanup = "uncertain";
            return;
          }
          if (isProcessGroupGoneByKernel(childPid)) {
            return;
          }
        }
        cleanup = "cooperative";
        try {
          process.kill(-childPid, params.killSignal ?? "SIGTERM");
        } catch (error) {
          if (!hasErrnoCode(error, "ESRCH")) {
            cleanup = "uncertain";
          }
        }
        scheduleAdoptedChildZombieReapAfterExit(
          params.child,
          true,
          params.killGraceMs + COMMAND_PROCESS_GROUP_EXIT_CONFIRMATION_MS,
        );
        const deadline = performance.now() + params.killGraceMs;
        while (await groupAlive()) {
          const remaining = deadline - performance.now();
          if (remaining <= 0) {
            await forceAndObserve();
            return;
          }
          await sleep(Math.min(25, remaining));
        }
        cleanup = "cooperative";
      })();
      return !force;
    }
    if (!directChildAlive) {
      return false;
    }
    if (process.platform === "win32" && typeof childPid === "number") {
      startWindowsTermination(childPid, false);
      return true;
    }
    return false;
  };

  const settle = async (): Promise<"normal" | "cooperative" | "forced" | "uncertain"> => {
    await identityReady;
    if (windowsTerminationPromise) {
      await windowsTerminationPromise;
      return "forced";
    }
    await processTreeSettlement;
    return cleanup;
  };

  const cancel = () => {
    const abortDeferred = terminate();
    if (!abortDeferred) {
      params.cancelController.abort();
    } else {
      void settle().then(
        () => {
          if (!params.isCommandSettled()) {
            params.cancelController.abort();
          }
        },
        () => {},
      );
    }
  };

  if (preparation) {
    identityReady = preparation.then(
      async (prepared) => {
        const observed =
          typeof prepared === "number" || prepared === null ? prepared : readOriginalStart();
        originalStart = observed instanceof Promise ? await observed : observed;
        awaitingSpawn = false;
        if (terminateWhenSpawned) {
          terminate();
        }
      },
      () => {
        awaitingSpawn = false;
      },
    );
  }
  return { terminate, cancel, settle };
}
