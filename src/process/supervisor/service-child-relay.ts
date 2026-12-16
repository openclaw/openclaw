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
import type {
  ServiceChildControlMessage,
  ServiceChildRelayMessage,
  ServiceChildRelayRelease,
  ServiceChildStart,
} from "./service-child-protocol.js";
import { reserveStdioEntry, setStdioEntry } from "./service-child-stdio.js";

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
    } catch {
      // Disconnect owns parent loss; failed reporting must not abandon anchor reaping.
    }
  };
  const settleAnchorExit = () => {
    if (!anchorExit || !parentLineageReleased) {
      return;
    }
    // Reaping the anchor and releasing its lineage completes this relay's work.
    process.exitCode = anchorExit.code === 0 || anchorExit.signal === "SIGKILL" ? 0 : 1;
    if (process.connected) {
      process.disconnect?.();
    }
  };
  const releaseParentLineage = async () => {
    if (subreaper) {
      // Anchor death adopts even setsid/double-fork descendants into this
      // dedicated owner. Only its retained kernel wait can certify extinction.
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
      // These writers belong to the enclosing worker. They do not include this
      // relay's own lineage, and close before the relay exits.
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
      // The anchor already gave up its group without signalling it. Released
      // processes keep that group alive, so do not join its extinction here.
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
        // The admitted host owns this entry; portable relays have no embedded image inventory.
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
      closeSync(start.controlFd!);
      // Only the anchor and command may retain the host's lineage writer.
      if (start.lineageFd !== undefined) {
        closeSync(start.lineageFd);
      }
      // The anchor inherited these outputs. Close only the relay's duplicate writers
      // so output EOF does not depend on either process giving up cleanup authority.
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
