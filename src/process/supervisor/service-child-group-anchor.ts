import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, readFileSync } from "node:fs";
import { createRequire, flushCompileCache } from "node:module";
import { Socket } from "node:net";
import type { Readable } from "node:stream";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type * as lineageWriter from "../../node-host/node-worker-lineage-completion.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { monotonicNow, remainingMonotonicMs as left } from "../../shared/monotonic-time.js";
import { getProcessInstanceStartTime } from "../../shared/pid-alive.js";
import { enterAgentExecCgroup } from "../linux-exec-cgroup.js";
import { spawnWithInheritedOomScore } from "../linux-oom-score-spawn.js";
import { releaseProcessStdin } from "../release-stdin.js";
import {
  terminateRetainedProcessGroup,
  type BrokerChildGroupIdentity,
} from "../spawn-broker/cleanup.js";
import { serializeBrokerError } from "../spawn-broker/protocol.js";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "./cancellation-policy.js";
import type { acquireLinuxChildSubreaper } from "./linux-child-subreaper.js";
import { createServiceChildCleanupTrace } from "./service-child-cleanup-trace.js";
import { readServiceChildControl } from "./service-child-control-reader.js";
import {
  closeFds,
  commandStdio,
  delay,
  finishAnchorTransport,
  relayCommandOutput,
  waitForCommandOutput,
  type CommandOutputRelay,
} from "./service-child-group-anchor-io.js";
import {
  describeReleasedProcesses,
  findEscapedDescendants,
  hasLiveOwnedProcessGroupMembers,
  killOwnedProcessGroupMembers,
  readProcessGroupMembers,
} from "./service-child-group-ownership.js";
import {
  encodeServiceChildMessage,
  type ServiceChildAnchorMessage,
  type ServiceChildAnchorPayload,
  type ServiceChildControlMessage,
  type ServiceChildStart,
} from "./service-child-protocol.js";
import { releaseInheritedStdin } from "./service-child-stdio.js";

type AnchorState = "starting" | "active" | "closing" | "closed";
declare const WORKER_DEPLOY_BUILD: boolean;

// Idle backstop. A supervised service child can deadlock: the tool server
// holds its inherited lineage pipe open and waits for the host to close
// stdin, while the host waits on the child — so nothing ever asks the group
// to stop and the whole chain (anchor, relay, child, browser workers) leaks.
// While the anchor is "active", sample the cumulative CPU time of its OWN
// process-group members; if no member advances across the idle window, run
// the existing requestCleanup("cancel") path (graceful SIGTERM, then SIGKILL).
// CPU-delta, not wall clock: an idle-but-healthy server must not be reaped on
// a fast timer, so the window defaults to a generous 30 minutes and is
// overridable with OPENCLAW_SERVICE_CHILD_IDLE_MS.
const IDLE_BACKSTOP_WINDOW_MS = (() => {
  const parsed = Number(process.env.OPENCLAW_SERVICE_CHILD_IDLE_MS);
  return Number.isSafeInteger(parsed) && parsed >= 60_000 ? parsed : 1_800_000;
})();
const IDLE_BACKSTOP_SAMPLE_MS = 5_000;

// Cumulative utime+stime (/proc/<pid>/stat ticks) of this anchor's own group.
// Undefined when the census or procfs is unavailable — the backstop then
// stays dormant rather than acting on missing evidence.
const readOwnedGroupCpuTicks = (): number | undefined => {
  if (process.platform !== "linux") {
    return undefined;
  }
  let total = 0;
  try {
    for (const { pid, pgid } of readProcessGroupMembers(1_000)) {
      if (pgid !== process.pid) {
        continue;
      }
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // comm may contain spaces; utime/stime are fields 14/15 after state.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/);
      const utime = Number(fields[11]);
      const stime = Number(fields[12]);
      if (Number.isFinite(utime) && Number.isFinite(stime)) {
        total += utime + stime;
      }
    }
  } catch {
    return undefined;
  }
  return total;
};

export function runServiceChildGroupAnchor(): void {
  const launchGrant = createDeferredCore();
  let start: ServiceChildStart | undefined;
  let subreaper: ReturnType<typeof acquireLinuxChildSubreaper> | undefined;
  let descendantsReaped = false;
  let state: AnchorState = "starting";
  let sequence = 0;
  let lastHostSequence = 0;
  let command: ChildProcess | undefined;
  let payloadGroup: BrokerChildGroupIdentity | undefined;
  let groupStop: ReturnType<typeof terminateRetainedProcessGroup> | undefined;
  let lineageCompletion: typeof lineageWriter | undefined;
  let inheritedLineageClosed = false;
  let workerStarted = false;
  let workerLineageFds: number[] = [];
  let control: Socket | undefined;
  let ownedLineage: Readable | undefined;
  let rootResultDelivery: Promise<void> | undefined;
  let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const pendingOutput = new Set(["stdout", "stderr"] as const);
  let outputRelays: CommandOutputRelay[] = [];
  let lineageClosed: boolean | undefined;
  let markHostLineageClosed: (() => void) | undefined;
  let forceCleanup = false;
  let forcedAtCompletion = false;
  let parentLost = false;
  const forceCleanupRequested = createDeferredCore();
  const lineageDone = createDeferredCore();
  const rootExited = createDeferredCore();
  const rootSettledDone = createDeferredCore();
  const startupErrorAcknowledged = createDeferredCore();
  const retirementReady = createDeferredCore<boolean>();
  const waitForRetirement = (ms: number) =>
    Promise.race([retirementReady.promise, delay(ms).then(() => false)]);
  let closingSequence: number | undefined;
  let inputEndRequested = false;
  let finishInput: (() => void) | undefined;

  const traceCleanup = createServiceChildCleanupTrace(() => ({
    parentPid: process.ppid,
    commandPid: command?.pid,
    state,
    rootExited: rootExit !== undefined,
    rootCode: rootExit?.code,
    rootSignal: rootExit?.signal,
    stdoutEof: command?.stdout?.readableEnded,
    stderrEof: command?.stderr?.readableEnded,
    stdoutSettled: !pendingOutput.has("stdout"),
    stderrSettled: !pendingOutput.has("stderr"),
    lineageClosed,
    descendantsReaped,
    parentLost,
  }));

  // Arms the idle backstop once the command reaches "active". Any CPU advance
  // by any own-group member resets the window; only a fully frozen group for
  // the whole window triggers cleanup. The census only ever counts members of
  // this anchor's process group, so the gateway's group can never be signalled.
  const startIdleBackstop = () => {
    let lastTicks = readOwnedGroupCpuTicks();
    let lastAdvance = Date.now();
    const timer = setInterval(() => {
      if (state !== "active") {
        clearInterval(timer);
        return;
      }
      const ticks = readOwnedGroupCpuTicks();
      if (ticks === undefined || lastTicks === undefined) {
        lastTicks = ticks;
        return;
      }
      if (ticks !== lastTicks) {
        lastTicks = ticks;
        lastAdvance = Date.now();
        return;
      }
      if (Date.now() - lastAdvance < IDLE_BACKSTOP_WINDOW_MS) {
        return;
      }
      clearInterval(timer);
      traceCleanup("idle-backstop");
      void requestCleanup("cancel");
    }, IDLE_BACKSTOP_SAMPLE_MS);
    timer.unref?.();
  };

  const send = async (message: ServiceChildAnchorPayload) => {
    if (!start || !control || control.destroyed) {
      return;
    }
    sequence += 1;
    await new Promise<void>((resolve) => {
      control!.write(
        encodeServiceChildMessage({ ...message, generation: start!.generation, sequence }),
        (error) => {
          if (message.type === "root-result" || message.type === "closing") {
            traceCleanup(message.type + (error ? "-write-failed" : "-written"));
          }
          resolve();
        },
      );
    });
  };

  const finish = (code: number) => finishAnchorTransport(control, code);
  const signalEscapedDescendants = (signal: "SIGTERM" | "SIGKILL") => {
    for (const { pid } of findEscapedDescendants(command?.pid) ?? []) {
      try {
        process.kill(pid, signal);
      } catch {}
    }
  };

  const closeAuthority = async (
    reason: Extract<ServiceChildAnchorMessage, { type: "closing" }>["reason"],
    hardKill: boolean,
    deadline = monotonicNow() + GRACEFUL_CANCEL_TIMEOUT_MS,
  ) => {
    if (!start || state === "closed") {
      return;
    }
    if (start.treeOwnership === "linux-subreaper") {
      if (command && !descendantsReaped) {
        throw new Error("native owner cannot close before descendant extinction");
      }
      traceCleanup("closing-receipt");
      state = "closed";
      closeFds(start.parentLineageFds);
      closingSequence = sequence + 1;
      await send({
        type: "closing",
        reason,
        ...(forcedAtCompletion && { forced: true }),
        ...(descendantsReaped ? { descendantsReaped: true } : {}),
      });
      const acknowledged = await waitForRetirement(Math.max(0, deadline - monotonicNow()));
      finish(acknowledged ? 0 : 1);
      return;
    }
    state = "closed";
    if (hardKill && start.lineageFd === undefined && !lineageClosed) {
      process.kill(0, "SIGKILL");
      return;
    }
    const requiresAcknowledgement = start.acknowledgeClosing === true;
    closingSequence = requiresAcknowledgement ? sequence + 1 : undefined;
    const remainingMs = deadline - monotonicNow();
    if (remainingMs > 0) {
      void send({ type: "closing", reason, ...(forcedAtCompletion && { forced: true }) }).then(
        () => {
          if (!requiresAcknowledgement) {
            retirementReady.resolve(true);
          }
        },
        () => retirementReady.resolve(false),
      );
    }
    if (
      remainingMs <= 0 ||
      !(await waitForRetirement(remainingMs)) ||
      monotonicNow() >= deadline ||
      hardKill
    ) {
      process.kill(0, "SIGKILL");
      return;
    }
    finish(0);
  };

  const closeInheritedLineage = () => {
    if (start?.lineageFd !== undefined && !inheritedLineageClosed) {
      inheritedLineageClosed = true;
      closeSync(start.lineageFd);
    }
  };

  const reportStartupFailure = async (cause: unknown, hardKill = false) => {
    const error = toErrorObject(cause, "Service child failed to start");
    closeInheritedLineage();
    await send({
      type: "startup-error",
      anchorPid: process.pid,
      error: error.message,
      errorDetails: serializeBrokerError(error),
    });
    await Promise.race([startupErrorAcknowledged.promise, retirementReady.promise]);
    if (subreaper) {
      while (!(descendantsReaped = subreaper.drain("SIGKILL"))) {
        await delay(10, true);
      }
    }
    await closeAuthority("lineage-lost", hardKill);
  };

  const settleLostHostLineage = () => {
    if (parentLost && start?.terminateOnHostLoss && descendantsReaped) {
      lineageClosed = true;
      lineageDone.resolve();
    }
  };

  const requestCleanup = async (
    reason: Extract<ServiceChildAnchorMessage, { type: "closing" }>["reason"],
    signal: "SIGTERM" | "SIGKILL" = "SIGTERM",
  ) => {
    if (!start || state === "closed") {
      return;
    }
    traceCleanup("cancel-received", signal);
    parentLost ||= reason === "parent-lost";
    const force = signal === "SIGKILL" || (parentLost && start.terminateOnHostLoss === true);
    settleLostHostLineage();
    if (state === "closing") {
      forceCleanup ||= force;
      if (forceCleanup) {
        groupStop?.force();
        forceCleanupRequested.resolve();
      }
      return;
    }
    state = "closing";
    forceCleanup = force;
    if (!command) {
      await reportStartupFailure("command startup cancelled before spawn", true);
      return;
    }
    if (payloadGroup && !subreaper) {
      try {
        groupStop ??= terminateRetainedProcessGroup(payloadGroup, force ? "SIGKILL" : "SIGTERM");
        if (force) {
          groupStop.force();
        }
        await groupStop.settled;
        await rootExited.promise;
        await rootResultDelivery;
        await closeAuthority(reason, forceCleanup || !lineageClosed);
      } catch (error) {
        await send({ type: "result-error", error: String(error) });
        finish(1);
      }
      return;
    }
    const deadline = monotonicNow() + GRACEFUL_CANCEL_TIMEOUT_MS;
    const termGraceDone = delay(GRACEFUL_CANCEL_TIMEOUT_MS);
    const waitWithinGrace = (done: Promise<unknown>) =>
      Promise.race([done, termGraceDone, forceCleanupRequested.promise]);
    if (!start.ownedWorker && !forceCleanup && rootExit && pendingOutput.size > 0) {
      traceCleanup("root-output-grace-wait");
      await waitWithinGrace(rootSettledDone.promise);
      traceCleanup("root-output-grace-settled");
    }
    if (subreaper) {
      try {
        traceCleanup("descendants-wait");
        while (!subreaper.drain(forceCleanup || left(deadline) <= 0 ? "SIGKILL" : "SIGTERM")) {
          await delay(10, true);
        }
        descendantsReaped = true;
        traceCleanup("root-result-output-wait");
        await rootSettledDone.promise;
        traceCleanup("root-result-output-settled");
        settleLostHostLineage();
        traceCleanup("lineage-wait");
        await lineageDone.promise;
        traceCleanup("lineage-settled");
        if (!lineageClosed) {
          throw new Error("native owner lost lineage observation before EOF");
        }
        if (start.ownedWorker && lineageCompletion) {
          let recorded = false;
          try {
            recorded = lineageCompletion.recordNodeWorkerDescendantsReaped(start.cleanupBinding);
          } catch {}
          if (!recorded) {
            await send({
              type: "output",
              stream: "stderr",
              chunk:
                "node worker descendant extinction was not recorded; restart recovery retains capacity\n",
            });
          }
        }
        await closeAuthority(reason, false);
      } catch (error) {
        traceCleanup("cleanup-error");
        await send({
          type: "result-error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    const settled = start.ownedWorker
      ? Promise.all([rootExited.promise, lineageDone.promise])
      : lineageDone.promise;
    if (!forceCleanup) {
      if (!start.ownedWorker) {
        signalEscapedDescendants("SIGTERM");
      }
      process.kill(0, "SIGTERM");
      await waitWithinGrace(settled);
    }
    if (start.ownedWorker) {
      if (!rootExit) {
        command.kill("SIGKILL");
      }
      if (!lineageClosed) {
        killOwnedProcessGroupMembers();
      }
      await settled;
      await rootResultDelivery;
      let lineageRecorded = false;
      if (lineageClosed && lineageCompletion) {
        try {
          lineageRecorded = lineageCompletion.recordNodeWorkerLineageSettled(start.cleanupBinding);
        } catch {}
      }
      if (!lineageRecorded) {
        await send({
          type: "output",
          stream: "stderr",
          chunk:
            "node worker lineage completion was not recorded; restart recovery will retain capacity until cleanup can be verified\n",
        });
      }
      if (!forceCleanup) {
        await waitWithinGrace(rootSettledDone.promise);
      }
      await closeAuthority(reason, true);
      return;
    }
    if (lineageClosed && !rootExit && !forceCleanup) {
      await waitWithinGrace(rootExited.promise);
    }
    if (rootExit && !forceCleanup) {
      await waitWithinGrace(rootSettledDone.promise);
    }
    if (state !== "closing") {
      return;
    }
    for (;;) {
      if (forceCleanup || !rootExit || pendingOutput.size > 0 || !lineageClosed) {
        break;
      }
      const remainingMs = Math.max(0, left(deadline));
      if (remainingMs <= 0) {
        break;
      }
      if (hasLiveOwnedProcessGroupMembers(remainingMs) === false) {
        await closeAuthority(reason, false, deadline);
        return;
      }
      const nextObservationMs = Math.min(100, Math.max(0, left(deadline)));
      if (nextObservationMs <= 0) {
        break;
      }
      await Promise.race([delay(nextObservationMs), forceCleanupRequested.promise]);
    }
    signalEscapedDescendants("SIGKILL");
    await closeAuthority(reason, true);
  };

  const settleDescendants = async () => {
    if (!start || start.ownedWorker || !command || state !== "active") {
      return;
    }
    if (payloadGroup) {
      if (rootExit?.code !== 0 || rootExit.signal) {
        return;
      }
      try {
        const reaped = subreaper?.drain();
        if (!reaped && (!subreaper || start.releaseOnRootExit)) {
          groupStop ??= terminateRetainedProcessGroup(payloadGroup, "SIGKILL");
          await groupStop.settled;
          forcedAtCompletion = groupStop.signaled;
          if (state !== "active") {
            return;
          }
        } else {
          forcedAtCompletion = !reaped;
        }
        if (reaped || !start.releaseOnRootExit) {
          await requestCleanup(
            forcedAtCompletion ? "cancel" : "lineage-closed",
            forcedAtCompletion ? "SIGKILL" : "SIGTERM",
          );
          return;
        }
      } catch {
        forcedAtCompletion = true;
        await requestCleanup("cancel", "SIGKILL");
        return;
      }
    }
    if (!start.releaseOnRootExit) {
      return;
    }
    const survivors = describeReleasedProcesses(command.pid, subreaper?.children());
    if (!survivors) {
      void requestCleanup("cancel");
      return;
    }
    state = "closed";
    closingSequence = sequence + 1;
    await send({ type: "released", survivors, ...(forcedAtCompletion && { forced: true }) });
    await waitForRetirement(GRACEFUL_CANCEL_TIMEOUT_MS);
    closeFds(start.parentLineageFds);
    ownedLineage?.destroy();
    const drained = Promise.all(outputRelays.map((relay) => relay.release()));
    command.unref();
    const transportClosed =
      control && !control.destroyed ? once(control, "close").catch(() => undefined) : undefined;
    finish(0);
    await Promise.race([transportClosed, delay(GRACEFUL_CANCEL_TIMEOUT_MS)]);
    await drained;
  };

  const onControlMessage = (message: ServiceChildControlMessage) => {
    if (
      !start ||
      message.generation !== start.generation ||
      !Number.isSafeInteger(message.sequence) ||
      message.sequence <= lastHostSequence
    ) {
      return;
    }
    if (message.type === "closing-ack") {
      if (
        state === "closed" &&
        closingSequence !== undefined &&
        message.closingSequence === closingSequence
      ) {
        lastHostSequence = message.sequence;
        traceCleanup("closing-acknowledged");
        retirementReady.resolve(true);
      }
      return;
    }
    if (state === "closed") {
      return;
    }
    lastHostSequence = message.sequence;
    switch (message.type) {
      case "launch":
        launchGrant.resolve();
        return;
      case "startup-error-ack":
        startupErrorAcknowledged.resolve();
        return;
      case "lineage-closed":
        markHostLineageClosed?.();
        return;
      case "stdin-end":
        inputEndRequested = true;
        finishInput?.();
        return;
      case "release":
        void settleDescendants();
        return;
      case "worker-close":
        if (!start.ownedWorker) {
          return;
        }
        if (!command) {
          void requestCleanup("cancel");
        } else if (command.connected) {
          command.disconnect();
        }
        return;
      case "worker-start":
        if (!start.ownedWorker || workerStarted || state !== "active") {
          return;
        }
        if (!command?.connected) {
          void requestCleanup("parent-lost");
          return;
        }
        workerStarted = true;
        command.send(
          {
            type: "openclaw-worker-start-v1",
            lineageFds: workerLineageFds,
            ...(start.nativeProcessOwner ? { nativeProcessOwner: start.nativeProcessOwner } : {}),
          },
          (error) => {
            if (error) {
              void requestCleanup("parent-lost");
            }
          },
        );
        return;
      default:
        if (command && message.signal === "SIGKILL") {
          void send({ type: "cancel-received" });
        }
        void requestCleanup("cancel", message.signal);
    }
  };

  const onControlLoss = () => {
    retirementReady.resolve(false);
    void requestCleanup("parent-lost");
  };

  const startCommand = async (next: ServiceChildStart) => {
    const controlFd = next.controlFd;
    if (controlFd === undefined) {
      state = "closed";
      finish(1);
      return;
    }
    start = next;
    const socket = process.versions.bun
      ? new Socket({ readable: true, writable: true })
      : new Socket({ fd: controlFd, readable: true, writable: true });
    control = socket;
    readServiceChildControl(
      socket,
      (line) => {
        try {
          // SAFETY: the private host control channel only writes encoded control messages.
          onControlMessage(JSON.parse(line) as ServiceChildControlMessage);
        } catch {
          void requestCleanup("parent-lost");
        }
      },
      () => void requestCleanup("parent-lost"),
    );
    socket.once("end", onControlLoss);
    socket.once("close", onControlLoss);
    socket.once("error", onControlLoss);
    if (process.versions.bun) {
      // SAFETY: Bun 1.4+ uses this fd overload for its own inherited stdio.
      (socket as Socket & { connect(options: { fd: number }): Socket }).connect({ fd: controlFd });
    }

    if (next.executionIntent === "agent-tool") {
      enterAgentExecCgroup(next.executionScopeKey);
    }
    lineageCompletion =
      next.ownedWorker && (typeof WORKER_DEPLOY_BUILD !== "boolean" || !WORKER_DEPLOY_BUILD)
        ? await import("../../node-host/node-worker-lineage-completion.js").catch(() => undefined)
        : undefined;
    if (next.treeOwnership === "linux-subreaper") {
      try {
        const nativeOwner =
          typeof WORKER_DEPLOY_BUILD === "boolean" && WORKER_DEPLOY_BUILD
            ? undefined
            : await import("./linux-child-subreaper.js");
        if (!nativeOwner) {
          throw new Error("portable workers require their admitted host-native process owner");
        }
        subreaper = nativeOwner.acquireLinuxChildSubreaper();
      } catch (error) {
        await reportStartupFailure(error);
        return;
      }
    }
    if (next.type === "prepare") {
      await send({ type: "prepared" });
      await Promise.race([launchGrant.promise, retirementReady.promise]);
    }
    if (
      state !== "starting" ||
      socket.destroyed ||
      socket.readableEnded ||
      socket.writableEnded ||
      !process.connected
    ) {
      await requestCleanup("parent-lost");
      return;
    }
    const { stdio, lineageFd, inheritedLineageFds } = commandStdio(start);
    workerLineageFds = inheritedLineageFds;
    let shutdownOutput: ((fd: number, how: number) => number) | undefined;
    try {
      if (process.versions.bun && (process.platform === "darwin" || process.platform === "linux")) {
        // SAFETY: Bun's built-in FFI binds only the POSIX socket shutdown ABI here.
        const ffi = createRequire(import.meta.url)("bun:ffi") as {
          dlopen(
            path: string,
            symbols: Record<string, { args: string[]; returns: string }>,
          ): {
            symbols: { shutdown: (fd: number, how: number) => number };
          };
        };
        const library = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
        shutdownOutput = ffi.dlopen(library, {
          shutdown: { args: ["i32", "i32"], returns: "i32" },
        }).symbols.shutdown;
      }
      command = spawnWithInheritedOomScore(start.command, start.args, {
        cwd: start.cwd,
        env: start.env,
        argv0: start.argv0,
        sandboxTransport: start.sandboxTransport,
        stdio,
        detached: start.detachedPayload === true,
        windowsHide: true,
      });
      if (command.pid) {
        if (start.detachedPayload) {
          const root = command;
          payloadGroup = {
            pid: command.pid,
            startedAt: getProcessInstanceStartTime(command.pid),
            isLeaderAlive: () => root.exitCode === null && root.signalCode === null,
          };
        }
        subreaper?.retainSpawnedChild(command.pid, command);
      }
      await once(command, "spawn");
      releaseInheritedStdin(next);
    } catch (error) {
      await reportStartupFailure(error);
      return;
    }
    const settleLineage = async (closed: boolean) => {
      if (lineageClosed !== undefined) {
        return;
      }
      lineageClosed = closed;
      lineageDone.resolve();
      traceCleanup(closed ? "lineage-eof" : "lineage-failed");
      if (closed) {
        if (state !== "active" || next.releaseOnRootExit || next.detachedPayload) {
          return;
        }
        await rootExited.promise;
        if (pendingOutput.size === 0) {
          await rootSettledDone.promise;
        }
        if (state !== "active") {
          return;
        }
      }
      await requestCleanup("lineage-lost");
    };
    const markLineageClosed = () => void settleLineage(true);
    if (start.lineageFd !== undefined) {
      markHostLineageClosed = markLineageClosed;
      closeInheritedLineage();
    } else {
      // SAFETY: without a host descriptor, commandStdio reserves this entry as a pipe.
      const lineage = command.stdio[lineageFd] as Readable | null;
      if (!lineage) {
        await send({ type: "startup-error", error: "command lineage pipe was not created" });
        await requestCleanup("lineage-lost", "SIGKILL");
        return;
      }
      ownedLineage = lineage;
      lineage.once("end", markLineageClosed);
      const markLineageFailed = () => void settleLineage(false);
      lineage.once("close", () => {
        if (!lineage.readableEnded) {
          markLineageFailed();
        }
      });
      lineage.once("error", markLineageFailed);
      lineage.resume();
    }
    const settleRoot = () => {
      if (rootResultDelivery && pendingOutput.size === 0) {
        rootSettledDone.resolve(rootResultDelivery);
      }
    };
    const outputCommand = command;
    outputRelays = (["stdout", "stderr"] as const).map((stream) =>
      relayCommandOutput(outputCommand[stream]!, process[stream], () => {
        shutdownOutput?.(stream === "stdout" ? 1 : 2, 1);
        pendingOutput.delete(stream);
        traceCleanup("output-settled-" + stream);
        settleRoot();
      }),
    );
    if (start.stdinMode !== "inherit" && command.stdin) {
      const destination = command.stdin;
      const endInput = () => {
        if (!next.terminateOnHostLoss || inputEndRequested) {
          destination.end();
        }
      };
      finishInput = () => {
        if (process.stdin.readableEnded) {
          endInput();
        }
      };
      let inputClosed = false;
      const stopInput = () => {
        process.stdin.unpipe(destination);
        process.stdin.off("end", endInput);
        releaseProcessStdin();
        if (!inputClosed) {
          inputClosed = true;
          void send({ type: "stdin-closed" });
        }
      };
      destination.once("error", stopInput);
      destination.once("close", stopInput);
      process.stdin.pipe(destination, { end: false });
      if (process.stdin.readableEnded) {
        endInput();
      } else {
        process.stdin.once("end", endInput);
      }
    }
    command.once("error", (error) => {
      if (state === "starting") {
        void reportStartupFailure(error);
      }
    });
    if (start.ownedWorker) {
      command.on("message", (message: unknown) => {
        if (state === "active") {
          void send({ type: "worker-message", message });
        }
      });
    }
    if (command.pid && state === "starting") {
      state = "active";
      startIdleBackstop();
      void send({
        type: "ready",
        commandPid: command.pid,
        anchorPid: process.pid,
        ...(subreaper ? { treeOwnership: "linux-subreaper" as const } : {}),
      });
    }
    command.once("exit", (code, signal) => {
      rootExit = { code, signal };
      traceCleanup("root-exit");
      rootResultDelivery = send({ type: "root-result", code, signal });
      rootExited.resolve();
      settleRoot();
      if (next.releaseOnRootExit && !next.terminateOnHostLoss && state === "active") {
        void (async () => {
          await waitForCommandOutput(outputRelays, rootSettledDone.promise);
          await rootResultDelivery;
          await settleDescendants();
        })();
      }
      if (subreaper && next.ownedWorker && state === "active") {
        void requestCleanup("lineage-lost");
      }
    });
  };

  const onParentSignal = () => {
    if (state === "active" || state === "starting") {
      void requestCleanup("parent-lost");
    }
  };
  process.on("SIGTERM", onParentSignal);
  process.on("SIGINT", onParentSignal);
  process.once("disconnect", onControlLoss);
  process.on("message", (raw: unknown) => {
    // SAFETY: the spawned relay is the sole sender on this private IPC channel.
    const message = raw as ServiceChildStart | { type: "parent-loss"; generation?: string };
    if (
      (message.type === "start" || message.type === "prepare") &&
      !start &&
      state === "starting"
    ) {
      if (
        isRecord(raw) &&
        raw.acknowledgeClosing !== undefined &&
        raw.acknowledgeClosing !== true
      ) {
        state = "closed";
        finish(1);
        return;
      }
      void startCommand(message);
    } else if (message.type === "parent-loss" && message.generation === start?.generation) {
      onControlLoss();
    }
  });
}

if (process.argv[2] === "--internal-worker-prewarm") {
  if (typeof WORKER_DEPLOY_BUILD !== "boolean" || !WORKER_DEPLOY_BUILD) {
    await import("../../node-host/node-worker-lineage-completion.js");
    if (process.platform === "linux") {
      await import("./linux-child-subreaper.js");
    }
  }
  flushCompileCache();
} else {
  runServiceChildGroupAnchor();
}
