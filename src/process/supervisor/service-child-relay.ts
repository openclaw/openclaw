import childProcess, { type ChildProcess } from "node:child_process";
import { closeSync, createWriteStream } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { stripNodeStartupHooks } from "../../../node-runtime-env.mjs";
import {
  registerSealedRuntimeProcessEntrypoints,
  resolveRuntimeProcessEntrypointUrl,
} from "../../infra/runtime-process-url.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerEnv,
} from "../../infra/runtime-worker-url.js";
import { resolveLaunchableNodePath } from "../../infra/stable-node-path.js";
import type { SpawnStdioEntry } from "../spawn-secret-input.js";
import type { acquireLinuxChildSubreaper } from "./linux-child-subreaper.js";
import { isOwnedProcessGroupGone } from "./service-child-group-ownership.js";
import { getProcessInstanceStartTime } from "../../shared/pid-alive.js";
import type {
  ServiceChildControlMessage,
  ServiceChildRelayMessage,
  ServiceChildRelayRelease,
  ServiceChildStart,
} from "./service-child-protocol.js";
import { releaseInheritedStdin, reserveStdioEntry, setStdioEntry } from "./service-child-stdio.js";

declare const WORKER_DEPLOY_BUILD: boolean;

if (typeof WORKER_DEPLOY_BUILD === "boolean" && WORKER_DEPLOY_BUILD) {
  registerSealedRuntimeProcessEntrypoints("serviceChildRelay", import.meta.url);
}

function runServiceChildRelay(): void {
  let generation: string | undefined;
  let anchor: ChildProcess | undefined;
  let parentLost = false;
  let forcedSequence: number | undefined;
  let anchorExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let parentLineageFds: number[] = [];
  let parentLineageReleased = false;
  let subreaper: ReturnType<typeof acquireLinuxChildSubreaper> | undefined;

  const report = (message: ServiceChildRelayMessage) => {
    if (!process.connected) {
      return;
    }
    try {
      process.send?.(message, () => {});
    } catch {}
  };
  const settleAnchorExit = () => {
    if (!anchorExit || !parentLineageReleased) {
      return;
    }
    process.exitCode = anchorExit.code === 0 || anchorExit.signal === "SIGKILL" ? 0 : 1;
    if (process.connected) {
      process.disconnect?.();
    }
  };
  const releaseParentLineage = async () => {
    if (subreaper) {
      while (!subreaper.drain("SIGKILL")) {
        await delay(10);
      }
      if (process.connected) {
        await new Promise<void>((resolve) => {
          process.send?.({ type: "custody-closed", generation }, () => resolve());
        });
      }
    }
    if (parentLineageFds.length > 0) {
      let reportedFailure = false;
      for (;;) {
        try {
          if (subreaper || isOwnedProcessGroupGone(anchor!.pid!)) {
            break;
          }
        } catch (error) {
          if (!reportedFailure) {
            reportedFailure = true;
            report({
              type: "relay-error",
              generation: generation!,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        await delay(100);
      }
      for (const fd of parentLineageFds) {
        closeSync(fd);
      }
      parentLineageFds = [];
    }
    parentLineageReleased = true;
    settleAnchorExit();
  };
  const notifyParentLoss = () => {
    if (parentLost) {
      return;
    }
    parentLost = true;
    if (anchorExit) {
      settleAnchorExit();
      return;
    }
    if (anchor?.connected) {
      anchor.send({ type: "parent-loss", generation });
    }
  };

  process.once("disconnect", notifyParentLoss);
  process.on("SIGTERM", notifyParentLoss);
  process.on("SIGINT", notifyParentLoss);
  // Parent-liveness backstop. If the host gateway dies without closing this
  // relay's IPC channel (crash, kill -9, namespace teardown), the channel can
  // stay open through inherited fds and no "disconnect" ever fires — the
  // relay, anchor and tool server then leak permanently. Poll the parent's
  // identity: PID plus process start time, so a reused PID cannot be mistaken
  // for a live parent, and a legitimately restarted gateway (new instance)
  // is correctly detected as loss. The relay never kills anything itself; it
  // only routes the existing parent-loss path so the anchor performs its
  // graceful group teardown. Requires two consecutive mismatches to ride out
  // transient /proc races. Stays dormant when the start time is unavailable.
  const PARENT_LIVENESS_POLL_MS = (() => {
    const parsed = Number(process.env.OPENCLAW_SERVICE_CHILD_PARENT_POLL_MS);
    return Number.isSafeInteger(parsed) && parsed >= 5_000 ? parsed : 30_000;
  })();
  const parentPid = process.ppid;
  const parentInstanceStart = getProcessInstanceStartTime(parentPid);
  let parentLossStreak = 0;
  const parentLivenessTimer = setInterval(() => {
    if (parentLost || parentInstanceStart === null) {
      clearInterval(parentLivenessTimer);
      return;
    }
    const startedAt = getProcessInstanceStartTime(parentPid);
    if (startedAt === parentInstanceStart) {
      parentLossStreak = 0;
      return;
    }
    parentLossStreak += 1;
    if (parentLossStreak < 2) {
      return;
    }
    clearInterval(parentLivenessTimer);
    notifyParentLoss();
  }, PARENT_LIVENESS_POLL_MS);
  parentLivenessTimer.unref?.();
  const forceAnchor = () => {
    if (!anchor || anchorExit || anchor.killed) {
      return;
    }
    try {
      if (!anchor.kill("SIGKILL")) {
        throw new Error("retained anchor SIGKILL was not delivered");
      }
    } catch (error) {
      report({
        type: "relay-error",
        generation: generation!,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const onMessage = async (raw: unknown) => {
    // SAFETY: the spawned host is the sole sender on this private IPC channel.
    const start = raw as ServiceChildStart | ServiceChildControlMessage | ServiceChildRelayRelease;
    if (start?.type === "release") {
      if (!generation || !anchor || start.generation !== generation) {
        return;
      }
      for (const fd of parentLineageFds) {
        closeSync(fd);
      }
      parentLineageFds = [];
      parentLineageReleased = true;
      anchor.unref();
      if (anchor.connected) {
        anchor.disconnect();
      }
      process.exitCode = 0;
      if (process.connected) {
        process.disconnect?.();
      }
      return;
    }
    if (start?.type === "cancel") {
      if (
        !generation ||
        start.generation !== generation ||
        start.signal !== "SIGKILL" ||
        !Number.isSafeInteger(start.sequence) ||
        start.sequence <= 0 ||
        forcedSequence !== undefined
      ) {
        return;
      }
      forcedSequence = start.sequence;
      forceAnchor();
      return;
    }
    if (generation) {
      return;
    }
    if (!start || (start.type !== "start" && start.type !== "prepare") || !start.generation) {
      process.exitCode = 1;
      return;
    }
    generation = start.generation;
    if (start.controlFd === undefined) {
      report({ type: "relay-error", generation, error: "service child control fd is missing" });
      process.exitCode = 1;
      return;
    }
    const anchorUrl = start.nativeProcessOwner
      ? new URL(start.nativeProcessOwner)
      : resolveRuntimeProcessEntrypointUrl("serviceChildGroupAnchor");
    const stdio: SpawnStdioEntry[] = ["inherit", "inherit", "inherit"];
    parentLineageFds = start.parentLineageFds ?? [];
    for (const fd of [start.controlFd, start.lineageFd, ...parentLineageFds, start.secretFd]) {
      if (fd !== undefined) {
        setStdioEntry(stdio, fd, fd);
      }
    }
    reserveStdioEntry(stdio, "ipc");
    try {
      if (start.retainNativeCustody) {
        if (
          start.treeOwnership !== "linux-subreaper" ||
          start.releaseOnRootExit ||
          start.ownedWorker
        ) {
          throw new Error("Retained native custody requires a strict Linux command scope");
        }
        subreaper = (await import("./linux-child-subreaper.js")).acquireLinuxChildSubreaper();
      }
      const executable = resolveLaunchableNodePath();
      const env = resolveRuntimeWorkerEnv(anchorUrl, process.env);
      if (env.NODE_OPTIONS !== undefined) {
        env.NODE_OPTIONS = stripNodeStartupHooks(env.NODE_OPTIONS);
      }
      if (start.nativeProcessOwner) {
        delete env.BUN_BE_BUN;
      }
      anchor = childProcess.spawn(executable, resolveRuntimeWorkerArgv(anchorUrl, executable), {
        stdio,
        detached: true,
        windowsHide: true,
        env,
      });
      if (anchor.pid) {
        subreaper?.retainSpawnedChild(anchor.pid, anchor);
      }
    } catch (error) {
      report({
        type: "relay-error",
        generation,
        error: error instanceof Error ? error.message : String(error),
      });
      process.exitCode = 1;
      return;
    }
    if (!anchor.connected) {
      report({ type: "relay-error", generation, error: "anchor lifecycle IPC was not created" });
      anchor.kill("SIGKILL");
      process.exitCode = 1;
      return;
    }
    anchor.once("spawn", () => {
      releaseInheritedStdin(start);
      closeSync(start.controlFd!);
      if (start.lineageFd !== undefined) {
        closeSync(start.lineageFd);
      }
      if (process.versions.bun) {
        for (const fd of [1, 2]) {
          const output = createWriteStream("", { fd, autoClose: true });
          output.once("error", (error) => {
            report({ type: "relay-error", generation: start.generation, error: error.message });
            notifyParentLoss();
          });
          output.end();
        }
      } else {
        process.stdout.destroy();
        process.stderr.destroy();
      }
      if (forcedSequence !== undefined) {
        forceAnchor();
        return;
      }
      anchor?.send(start);
      if (parentLost) {
        anchor?.send({ type: "parent-loss", generation });
      }
    });
    anchor.once("error", (error) => {
      report({ type: "relay-error", generation: generation!, error: error.message });
    });
    anchor.once("exit", (code, signal) => {
      anchorExit = { code, signal };
      void releaseParentLineage().catch((error: unknown) => {
        report({
          type: "relay-error",
          generation: generation!,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });
  };
  process.on("message", (raw: unknown) => {
    void onMessage(raw).catch((error: unknown) => {
      if (generation) {
        report({ type: "relay-error", generation, error: String(error) });
      }
      notifyParentLoss();
    });
  });
}

runServiceChildRelay();
