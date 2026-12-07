import type { ChildProcess, SendHandle } from "node:child_process";
import { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { readRegularFile } from "@openclaw/fs-safe/advanced";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import type { ReadFilePage } from "../../agents/sessions/tools/read-file-page.js";
import { throwSettledAggregate } from "../../infra/error-graph-internal.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { getProcessInstanceStartTime } from "../../shared/pid-alive.js";
import { isProcessGroupGone } from "../child-process-tree.js";
import { spawnInAgentExecCgroup } from "../linux-exec-cgroup.js";
import { spawnWithInheritedOomScore } from "../linux-oom-score-spawn.js";
import { readLiveProcessGroups } from "../supervisor/service-child-group-ownership.js";
import { disposeFailedChild, waitForBrokerChildCompletion } from "./child-completion.js";
import {
  drainCurrentBrokerProcessGroup,
  isBrokerChildGroupAlive,
  terminateLostBrokerChild,
  type BrokerChildGroupIdentity,
} from "./cleanup.js";
import { createBrokerExecaAdmissionFailure } from "./execa-protocol.js";
import type { BrokerExecaProcess } from "./execa-worker.js";
import { prepareProcessOutputFile } from "./file-output.js";
import { createBrokerReceiver } from "./ipc.js";
import { holdPipeForTransfer, takePipePrefix } from "./pipe.js";
import {
  childCapacityError,
  type BrokerAdmission,
  MAX_NATIVE_RESOURCES,
  MAX_PENDING_SPAWNS,
  serializeBrokerError,
  SpawnBrokerError,
  type BrokerRequest,
  type BrokerResponse,
} from "./protocol.js";
import type {
  BrokerBootstrap,
  BrokerResourceRequest,
  BrokerResourceResponse,
} from "./resource-protocol.js";
import { createBrokerNativeResourceServer } from "./resource-server.js";
import { createWorkerSender } from "./worker-sender.js";

type Owned = {
  child: ChildProcess;
  detached: boolean;
  execa?: BrokerExecaProcess;
  output?: Promise<number>;
  announced: boolean;
  events: BrokerResponse[];
  exited: boolean;
  resultSettled: boolean;
  closed: Promise<void>;
  stopping?: Promise<void>;
  groupIdentity?: BrokerChildGroupIdentity;
  groupGone?: boolean;
  openPipes: Set<number>;
};
type Admission =
  | { type: "started"; entry: Owned; pid: number }
  | { type: "failed"; execa: BrokerExecaProcess };
const owned = new Map<number, Owned>();
// One reservation spans startup and retained custody, without counting either twice.
const childAdmissions = new Map<number, BrokerAdmission>();
// Finished commands whose detached group may still hold descendants.
const retained = new Map<number, { entry: Owned; identity: BrokerChildGroupIdentity }>();
let sweeping = false;
let sweepWait = 50;
const receiver = createBrokerReceiver();
let stopping = false;
const starting = new Map<number, { canceled?: boolean; signal?: NodeJS.Signals | number }>();
const launchGrants = new Map<number, ReturnType<typeof createDeferredCore<boolean>>>();
let resources: Awaited<ReturnType<typeof createBrokerNativeResourceServer>> | undefined;
let startup: "waiting" | "initializing" | "ready" = "waiting";
let initialization = Promise.resolve();
const launches = new Set<Promise<void>>();
const fileReads = new Map<number, { canceled: boolean; controller: AbortController }>();

const sender = createWorkerSender((message, handle, callback) => {
  if (!process.send || !process.connected) {
    callback(new Error("Spawn broker parent disconnected"));
    return;
  }
  process.send(message, handle, { keepOpen: false }, callback);
});

function report(
  message: BrokerResponse | BrokerResourceResponse,
  handle?: SendHandle,
): Promise<void> {
  return sender.send(message, handle).catch((error: unknown) => {
    shutdown();
    throw error;
  });
}

function forget(id: number, entry: Owned): void {
  if (entry.announced && entry.exited && entry.resultSettled && entry.openPipes.size === 0) {
    // An ordinary command's group is usually already gone; release its slot now.
    if (entry.groupIdentity && !entry.groupGone && !isProcessGroupGone(entry.groupIdentity.pid)) {
      // The command result is complete, but an inherited detached group can
      // still own descendants. Keep its original identity until group extinction.
      if (!retained.has(id)) {
        retained.set(id, { entry, identity: entry.groupIdentity });
        sweepWait = 50;
        if (!sweeping) {
          sweeping = true;
          void sweepRetainedGroups();
        }
      }
      return;
    }
    owned.delete(id);
    childAdmissions.delete(id);
  }
}

/**
 * One loop observes every retained group, sharing a single process census per pass,
 * so its cost grows with the number of groups rather than with their square.
 */
async function sweepRetainedGroups(): Promise<void> {
  try {
    for (; retained.size > 0; sweepWait = Math.min(sweepWait * 2, 1_000)) {
      await delay(sweepWait, undefined, { ref: false });
      // Shutdown keeps the entries for stopChild to settle the retained groups.
      if (stopping) {
        return;
      }
      // Read lazily: groups whose leader still runs never need the census.
      let census: { live: ReadonlySet<number> | undefined } | undefined;
      const liveGroups = () => (census ??= { live: readLiveProcessGroups() }).live;
      for (const [id, { entry, identity }] of retained) {
        try {
          if (isBrokerChildGroupAlive(identity, liveGroups)) {
            continue;
          }
          entry.groupGone = true;
          owned.delete(id);
          childAdmissions.delete(id);
        } catch {
          // An unreadable leader identity keeps custody; stopChild still settles it.
        }
        retained.delete(id);
      }
    }
  } finally {
    // Cleared in the same turn the loop finds no groups, so forget() never misses a restart.
    sweeping = false;
  }
}

function stopChild(entry: Owned): Promise<void> {
  return (entry.stopping ??= (async () => {
    const { child, execa } = entry;
    if (child.connected) {
      child.disconnect();
    }
    // Arm the group join before cancellation lets the leader exit. A retained
    // identity also permits cleanup after the command has already closed.
    const directChildAlive = child.exitCode === null && child.signalCode === null;
    const groupAlive =
      !entry.groupGone &&
      (entry.groupIdentity ? isBrokerChildGroupAlive(entry.groupIdentity) : directChildAlive);
    const termination =
      child.pid && groupAlive
        ? terminateLostBrokerChild(child.pid, entry.detached, entry.groupIdentity)
        : undefined;
    void termination?.settled.catch(() => {});
    if (groupAlive && directChildAlive) {
      execa?.cancel();
    }
    // The host can no longer acknowledge transferred output. Settle both halves
    // of execa's forwarding pipes before joining its native result.
    for (const fd of entry.openPipes) {
      execa?.outputDrained(fd, new Error("Spawn broker is stopping"));
    }
    entry.openPipes.clear();
    for (const stream of execa?.stdio ?? child.stdio ?? []) {
      stream?.destroy();
    }
    await Promise.allSettled([entry.closed, execa?.result, entry.output]);
    await termination?.settled;
    entry.groupGone = true;
  })());
}

function shutdown(): void {
  if (stopping) {
    return;
  }
  stopping = true;
  for (const read of fileReads.values()) {
    read.controller.abort();
  }
  for (const grant of launchGrants.values()) {
    grant.resolve(false);
  }
  resources?.disconnect();
  sender.close(new Error("Spawn broker parent disconnected"));
  receiver.clear();
  const childStops = [...owned.values()].map(stopChild);
  for (const stopped of childStops) {
    void stopped.catch(() => {});
  }
  void (async () => {
    try {
      await initialization.catch(() => undefined);
      await Promise.allSettled(launches);
      const outcomes = await Promise.allSettled([
        ...childStops,
        ...[...owned.values()].map(stopChild),
        resources?.close(),
      ]);
      throwSettledAggregate(outcomes, "Spawn broker native cleanup failed");
      // Native owners have settled. Only abandoned members of our private group
      // remain; never signal the broker or tear down its isolate during cleanup.
      await drainCurrentBrokerProcessGroup();
    } catch (error) {
      process.exitCode = 1;
      process.stderr.write("Spawn broker cleanup failed: " + String(error) + "\n");
    } finally {
      process.stdin.destroy();
      if (process.connected) {
        process.disconnect?.();
      }
    }
  })();
}

async function readFile(message: Extract<BrokerRequest, { type: "read-file" }>): Promise<void> {
  const pending = { canceled: false, controller: new AbortController() };
  try {
    // Resource brokers can hold SQLite locks; only the command broker is a safe reader.
    if (resources || starting.size + fileReads.size >= MAX_PENDING_SPAWNS) {
      throw new SpawnBrokerError("Spawn broker cannot admit a raw file read");
    }
    fileReads.set(message.id, pending);
    let page: ReadFilePage | undefined;
    if (message.page) {
      const { captureReadFilePage } = await import("../../agents/sessions/tools/read-file-page.js");
      page = await captureReadFilePage(message.filePath, message.page, pending.controller.signal);
    } else {
      const { buffer } = await readRegularFile({ filePath: message.filePath });
      // Bound IPC messages while preserving the existing complete-byte read.
      for (let offset = 0; offset < buffer.length; offset += 512 * 1024) {
        if (stopping || pending.canceled) {
          return;
        }
        await report({
          type: "file-read-chunk",
          id: message.id,
          bytes: buffer.subarray(offset, offset + 512 * 1024),
        });
      }
    }
    if (!stopping && !pending.canceled) {
      await report({ type: "file-read-result", id: message.id, page });
    }
  } catch (error) {
    if (!stopping && !pending.canceled) {
      const failure = toErrorObject(error, "File read failed");
      await report({
        type: "file-read-result",
        id: message.id,
        error: failure,
        code: serializeBrokerError(failure).code,
      });
    }
  } finally {
    fileReads.delete(message.id);
  }
}

async function launch(
  message: Extract<BrokerRequest, { type: "spawn" | "prepare-spawn" | "spawn-execa" }>,
): Promise<void> {
  const refusal = childCapacityError(childAdmissions.values(), message.admission ?? "command");
  if (stopping || starting.size + fileReads.size >= MAX_PENDING_SPAWNS || refusal) {
    const error = new SpawnBrokerError(refusal ?? "Spawn broker startup capacity exceeded");
    // The ordered failed-admission result proves no native work was started.
    // No command metadata exists because this guard precedes spawn preparation.
    await report({
      type: "execa-result",
      id: message.id,
      result: createBrokerExecaAdmissionFailure(error),
    });
    await report({
      type: "error",
      id: message.id,
      error: serializeBrokerError(error),
      resultUnavailable: true,
    });
    return;
  }
  const pending: { canceled?: boolean; signal?: NodeJS.Signals | number } = {};
  childAdmissions.set(message.id, message.admission ?? "command");
  starting.set(message.id, pending);
  let spawnedChild: ChildProcess | undefined;
  let spawnedClose: Promise<void> | undefined;
  let spawnedGroupIdentity: BrokerChildGroupIdentity | undefined;
  let destination: Awaited<ReturnType<typeof prepareProcessOutputFile>> | undefined;
  const detached =
    message.options.detached === true ||
    (message.type === "spawn-execa" && message.options.killDescendants === true);
  const assertActive = () => {
    // Ordinary queued commands still settle cancellation through their native process result.
    if (
      stopping ||
      !process.connected ||
      (message.type === "prepare-spawn" && (pending.canceled || pending.signal))
    ) {
      throw new Error("Spawn broker is stopping");
    }
  };
  try {
    if (message.type !== "spawn-execa" && message.outputFile) {
      destination = await prepareProcessOutputFile(message.outputFile);
    }
    // Reserve the outbound channel before forking: ownership cannot wait behind
    // another descriptor acknowledgement or a large buffered command result.
    const admission = await sender.reserve<Admission>(async (publish) => {
      assertActive();
      if (message.type === "prepare-spawn") {
        const grant = createDeferredCore<boolean>();
        launchGrants.set(message.id, grant);
        try {
          await publish({ type: "prepared", id: message.id });
          if (!(await grant.promise)) {
            throw new Error("Spawn broker launch authority refused");
          }
          assertActive();
        } finally {
          launchGrants.delete(message.id);
        }
      }
      let execa: BrokerExecaProcess | undefined;
      if (message.type === "spawn-execa") {
        const { startBrokerExeca } = await import("./execa-worker.js");
        assertActive();
        execa = await startBrokerExeca(
          message.argv,
          message.options,
          assertActive,
          message.execCgroup,
        );
      }
      const outputStdio = destination?.stdio;
      const child =
        execa?.child ??
        (message.type !== "spawn-execa"
          ? spawnInAgentExecCgroup(message.execCgroup, () =>
              spawnWithInheritedOomScore(
                message.argv[0]!,
                message.argv.slice(1),
                outputStdio !== undefined
                  ? {
                      ...message.options,
                      stdio: message.options.stdio.map((entry, fd) =>
                        fd === 1 ? outputStdio : entry,
                      ),
                    }
                  : message.options,
              ),
            )
          : undefined);
      spawnedChild = child;
      if (!child) {
        throw new Error("Spawn broker command did not start");
      }
      spawnedClose = waitForBrokerChildCompletion(child);
      const output = destination?.start(child, detached, spawnedClose);
      if (detached && child.pid && process.platform !== "win32") {
        spawnedGroupIdentity = {
          pid: child.pid,
          startedAt: execa
            ? (execa.groupStartedAt ?? null)
            : getProcessInstanceStartTime(child.pid),
          isLeaderAlive: () => child.exitCode === null && child.signalCode === null,
        };
      }
      if (!execa) {
        // EMFILE/ENFILE can return before stdio exists; Node still owns error and close.
        if (child.stdio === undefined) {
          const closed = spawnedClose;
          const error = await new Promise<Error>((resolve) => {
            child.once("error", resolve);
          });
          await closed;
          throw error;
        }
        for (const [fd, stream] of child.stdio.entries()) {
          if (fd > 0 && !(destination && fd === 1) && stream instanceof Socket) {
            holdPipeForTransfer(stream);
          }
        }
      }
      if (execa && !child.pid) {
        for (const [fd] of execa.stdio.entries()) {
          execa.outputDrained(fd);
        }
        disposeFailedChild(child);
        return { type: "failed", execa };
      }
      const current: Owned = {
        child,
        detached,
        ...(spawnedGroupIdentity ? { groupIdentity: spawnedGroupIdentity } : {}),
        execa,
        output,
        announced: false,
        events: [],
        exited: false,
        resultSettled: !execa && !output,
        closed: spawnedClose,
        openPipes: new Set(
          (execa?.stdio ?? child.stdio).flatMap((stream, fd) =>
            stream instanceof Socket && !(destination && fd === 1) ? [fd] : [],
          ),
        ),
      };
      owned.set(message.id, current);
      if (pending.canceled) {
        execa?.cancel();
      }
      if (pending.signal !== undefined) {
        (execa?.kill ?? child.kill.bind(child))(pending.signal);
      }
      const event = (value: BrokerResponse) => {
        if (current.announced) {
          void report(value).catch(() => {});
        } else if (current.events.length < 32) {
          current.events.push(value);
        } else {
          child.kill("SIGKILL");
          shutdown();
        }
      };
      child.on("error", (error) =>
        event({ type: "error", id: message.id, error: serializeBrokerError(error) }),
      );
      child.on("message", (payload: object) =>
        event({ type: "ipc", id: message.id, message: payload }),
      );
      child.once("disconnect", () => event({ type: "disconnect", id: message.id }));
      child.once("exit", (code, signal) => event({ type: "exit", id: message.id, code, signal }));
      void spawnedClose.then(() => {
        // File output already publishes a receipt after native completion and file close.
        if (!output) {
          event({ type: "closed", id: message.id });
        }
        current.exited = true;
        forget(message.id, current);
      });
      if (output) {
        void (async () => {
          try {
            event({ type: "file-output", id: message.id, bytes: await output });
          } catch (error) {
            event({
              type: "file-output",
              id: message.id,
              error: serializeBrokerError(toErrorObject(error, "Process output failed")),
            });
          } finally {
            current.resultSettled = true;
            forget(message.id, current);
          }
        })();
      }
      if (execa) {
        void execa.result
          .then(async (result) => {
            event({ type: "execa-result", id: message.id, result });
            current.resultSettled = true;
            forget(message.id, current);
          })
          .catch((error: unknown) => {
            event({
              type: "error",
              id: message.id,
              error: serializeBrokerError(toErrorObject(error, "Spawn broker execa result failed")),
              resultUnavailable: true,
            });
            current.resultSettled = true;
            forget(message.id, current);
          });
      }
      if (!execa) {
        await new Promise<void>((resolve, reject) => {
          child.once("spawn", resolve);
          child.once("error", reject);
        });
      }
      if (!child.pid) {
        throw new Error("Spawn broker command has no process identifier");
      }
      await publish({ type: "owned", id: message.id, pid: child.pid });
      return { type: "started", entry: current, pid: child.pid };
    });
    if (admission.type === "failed") {
      const result = await admission.execa.result;
      await report({ type: "execa-result", id: message.id, result });
      await report({
        type: "error",
        id: message.id,
        error: {
          message: result.error?.message ?? result.shortMessage ?? "Command could not be spawned",
          code: result.code,
        },
      });
      return;
    }
    const current = admission.entry;
    const { child, execa } = current;
    if (stopping) {
      await stopChild(current);
      return;
    }
    const streams = execa?.stdio ?? child.stdio;
    for (const [fd, stream] of streams.entries()) {
      if (!(stream instanceof Socket) || (destination && fd === 1)) {
        continue;
      }
      stream.pause();
      await report({ type: "pipe", id: message.id, fd }, stream);
      const bytes = fd > 0 ? takePipePrefix(stream) : undefined;
      if (bytes?.length) {
        await report({ type: "pipe-prefix", id: message.id, fd, bytes });
      }
      if (!execa) {
        stream.destroy();
      }
    }
    await report({
      type: "spawned",
      id: message.id,
      pid: admission.pid,
      spawnfile: child.spawnfile,
      spawnargs: child.spawnargs,
      connected: child.connected,
      stdioLength: streams.length,
    });
    // Keep new arrivals behind earlier startup events while their IPC writes drain.
    for (;;) {
      const value = current.events.shift();
      if (value === undefined) {
        break;
      }
      await report(value);
    }
    current.announced = true;
    forget(message.id, current);
  } catch (error) {
    const current = owned.get(message.id);
    if (current) {
      await stopChild(current);
    } else {
      const termination = spawnedGroupIdentity
        ? terminateLostBrokerChild(spawnedGroupIdentity.pid, true, spawnedGroupIdentity)
        : undefined;
      void termination?.settled.catch(() => {});
      disposeFailedChild(spawnedChild);
      await spawnedClose;
      await termination?.settled;
    }
    await destination?.close();
    childAdmissions.delete(message.id);
    owned.delete(message.id);
    if (!stopping) {
      await report({
        type: "error",
        id: message.id,
        error: serializeBrokerError(error instanceof Error ? error : new Error(String(error))),
        resultUnavailable: true,
        ...(!spawnedChild?.pid ? { notStarted: true as const } : {}),
      });
    }
  } finally {
    starting.delete(message.id);
    if (!owned.has(message.id) && !spawnedChild?.pid) {
      childAdmissions.delete(message.id);
    }
  }
}

process.once("disconnect", shutdown);
const onSupervisorSignal = () => {
  // A cgroup stop can reach the broker before the Gateway finishes child cleanup.
  // Keep its transport alive until the parent relinquishes ownership through IPC.
  if (!process.connected) {
    shutdown();
  }
};
process.on("SIGTERM", onSupervisorSignal);
process.on("SIGINT", onSupervisorSignal);
process.on("message", (raw: unknown, handle: SendHandle) => {
  if (stopping) {
    if (handle instanceof Socket) {
      handle.destroy();
    }
    return;
  }
  if (startup === "waiting") {
    startup = "initializing";
    // SAFETY: The version-matched spawning host owns this private bootstrap channel.
    initialization = initialize(raw as BrokerBootstrap);
    void initialization.catch(shutdown);
    return;
  }
  if (startup !== "ready") {
    shutdown();
    return;
  }
  // Only the version-matched parent can write this private IPC channel.
  let decoded: unknown;
  try {
    decoded = receiver.receive(raw);
  } catch {
    shutdown();
    return;
  }
  if (decoded === undefined) {
    return;
  }
  // SAFETY: The version-matched host is the sole sender on this private IPC channel.
  const message = decoded as
    | BrokerRequest
    | Exclude<BrokerResourceRequest, { type: "resource-attach" }>;
  if (message.type === "shutdown") {
    shutdown();
    return;
  }
  if (message.type === "launch") {
    launchGrants.get(message.id)?.resolve(message.allowed);
    return;
  }
  if (message.type === "pipe-received") {
    sender.acknowledge(message.id, message.fd);
    return;
  }
  if (message.type === "cancel-read-file") {
    const read = fileReads.get(message.id);
    if (read) {
      read.canceled = true;
      read.controller.abort();
    }
    return;
  }
  if (message.type === "read-file") {
    const reading = readFile(message).catch(shutdown);
    launches.add(reading);
    void reading.finally(() => launches.delete(reading));
    return;
  }
  if (
    message.type === "spawn" ||
    message.type === "prepare-spawn" ||
    message.type === "spawn-execa"
  ) {
    const launched = launch(message).catch(shutdown);
    launches.add(launched);
    void launched.finally(() => launches.delete(launched));
    return;
  }
  if (
    message.type === "resource-seal" ||
    message.type === "resource-target" ||
    message.type === "resource-owner" ||
    message.type === "resource-close" ||
    message.type === "resource-release"
  ) {
    resources?.receive(message);
    return;
  }
  const entry = owned.get(message.id);
  if (!entry) {
    const pending = starting.get(message.id);
    if (pending && message.type === "cancel") {
      pending.canceled = true;
      launchGrants.get(message.id)?.resolve(false);
    }
    if (pending && message.type === "kill") {
      pending.signal = message.signal;
      launchGrants.get(message.id)?.resolve(false);
    }
    if (message.type === "ipc") {
      void report({
        type: "ipc-sent",
        id: message.id,
        sequence: message.sequence,
        error: { message: "Child process IPC channel is closed" },
      }).catch(() => {});
    }
    return;
  }
  if (message.type === "kill") {
    (entry.execa?.kill ?? entry.child.kill.bind(entry.child))(message.signal);
  } else if (message.type === "cancel") {
    entry.execa?.cancel();
  } else if (message.type === "output-drained") {
    entry.execa?.outputDrained(
      message.fd,
      message.error ? Object.assign(new Error(message.error.message), message.error) : undefined,
    );
    entry.openPipes.delete(message.fd);
    forget(message.id, entry);
  } else if (message.type === "disconnect" && entry.child.connected) {
    entry.child.disconnect();
  } else if (message.type === "ipc") {
    const acknowledge = (error: Error | null) => {
      void report({
        type: "ipc-sent",
        id: message.id,
        sequence: message.sequence,
        ...(error ? { error: serializeBrokerError(error) } : {}),
      }).catch(() => {});
    };
    if (!entry.child.connected) {
      acknowledge(new Error("Child process IPC channel is closed"));
    } else {
      try {
        entry.child.send(message.message, handle, { keepOpen: true }, acknowledge);
      } catch (error) {
        acknowledge(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }
});
async function initialize(bootstrap: BrokerBootstrap): Promise<void> {
  if (stopping || !process.connected) {
    return;
  }
  if (bootstrap.nativeResource) {
    const authority = bootstrap.nativeResource;
    try {
      resources = await createBrokerNativeResourceServer({
        endpoint: authority.endpoint,
        secret: authority.secret,
        generation: authority.generation,
        reportParent: report,
        canAdmit: () => !stopping && (resources?.size ?? 0) < MAX_NATIVE_RESOURCES,
      });
    } catch (error) {
      await report({
        type: "startup-failed",
        error: serializeBrokerError(toErrorObject(error, "Native resource server startup failed")),
      }).catch(() => {});
      throw error;
    }
    if (stopping) {
      resources.disconnect();
      return;
    }
  }
  startup = "ready";
  await report({ type: "ready", pid: process.pid });
}
