import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync } from "node:fs";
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
import { GRACEFUL_CANCEL_TIMEOUT_MS, ROOT_EXIT_OUTPUT_GRACE_MS } from "./cancellation-policy.js";
import type { acquireLinuxChildSubreaper } from "./linux-child-subreaper.js";
import { sendReservedProcessSignal, type ProcessSignalReservation } from "./process-signals.js";
import {
  isSameLiveProcess,
  terminateProcessTarget,
  KILL_CONFIRM_TIMEOUT_MS,
  type StopOutcome,
} from "./process-target-stop.js";
import {
  closeFds,
  commandStdio,
  delay,
  finishAnchorTransport,
  relayCommandOutput,
} from "./service-child-group-anchor-io.js";
import {
  describeLiveProcesses,
  describeReleasedProcesses,
  hasLiveOwnedProcessGroupMembers,
  killOwnedProcessGroupMembers,
} from "./service-child-group-ownership.js";
import {
  encodeServiceChildMessage,
  type ServiceChildAnchorMessage,
  type ServiceChildAnchorPayload,
  type ServiceChildControlMessage,
  type ServiceChildStart,
} from "./service-child-protocol.js";
import type { ReleasedProcess } from "./types.js";

type AnchorState = "starting" | "active" | "closing" | "closed";
declare const WORKER_DEPLOY_BUILD: boolean;

export function runServiceChildGroupAnchor(): void {
  const launchGrant = createDeferredCore();
  let start: ServiceChildStart | undefined;
  let subreaper: ReturnType<typeof acquireLinuxChildSubreaper> | undefined;
  let descendantsReaped = false;
  let retainedOwner = false;
  const reservations = new Map<number, ProcessSignalReservation>();
  let stopAttempt: ReturnType<typeof createDeferredCore<StopOutcome>> | undefined;
  let cleanupFailed = false;
  let unconfirmedStop: Extract<StopOutcome, { status: "uncertain" }> | undefined;
  let waitingTargets: ReleasedProcess[] | undefined;
  let parentLineageClosed = false;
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
  let rootSettlementStarted = false;
  let rootResultDelivery: Promise<void> | undefined;
  let rootExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const pendingOutput = new Set(["stdout", "stderr"] as const);
  let releaseOutput: Array<() => Promise<void>> = [];
  let lineageClosed = false;
  let lineageObservationFailed = false;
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
  let wakeRetirement: (() => void) | undefined;
  let closingSequence: number | undefined;
  let inputEndRequested = false;
  let finishInput: (() => void) | undefined;

  const send = async (message: ServiceChildAnchorPayload) => {
    if (!start || !control || control.destroyed) {
      return;
    }
    sequence += 1;
    await new Promise<void>((resolve) => {
      control!.write(
        encodeServiceChildMessage({ ...message, generation: start!.generation, sequence }),
        () => resolve(),
      );
    });
  };

  const finish = (code: number) => finishAnchorTransport(control, code);
  const closeParentLineage = () => {
    if (!parentLineageClosed) {
      parentLineageClosed = true;
      closeFds(start?.parentLineageFds);
    }
  };
  // A group signal misses descendants that left the group (setsid, GNU timeout).
  // Signal only those, while the tree still links them to the command; group
  // members keep their single group signal. A double fork that reparented away
  // is not found.
  const signalEscapedDescendants = (signal: "SIGTERM" | "SIGKILL") => {
    const descendants = new Set(describeReleasedProcesses(command?.pid)?.map(({ pid }) => pid));
    const escaped = describeLiveProcesses(
      ({ pid, pgid }) => pgid !== process.pid && descendants.has(pid),
    );
    for (const { pid } of escaped ?? []) {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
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
      // Never exchange owner death for descendant extinction. Startup failure
      // before admission has no application root; every admitted scope must drain.
      if (command && !descendantsReaped) {
        throw new Error("native owner cannot close before descendant extinction");
      }
      state = "closed";
      closeParentLineage();
      closingSequence = sequence + 1;
      await send({
        type: "closing",
        reason,
        ...(forcedAtCompletion && { forced: true }),
        ...(descendantsReaped ? { descendantsReaped: true } : {}),
      });
      const acknowledged = await Promise.race([
        retirementReady.promise,
        delay(Math.max(0, deadline - monotonicNow())).then(() => false),
      ]);
      stopAttempt?.resolve(
        acknowledged
          ? { status: "stopped" }
          : { status: "uncertain", reason: "Command cleanup acknowledgement unavailable" },
      );
      finish(acknowledged ? 0 : 1);
      return;
    }
    state = "closed";
    // Retained hosts have no observer outside this group. Killing the local
    // reader with unresolved lineage must not certify escaped descendants gone.
    if (hardKill && start.lineageFd === undefined && !lineageClosed) {
      process.kill(0, "SIGKILL");
      return;
    }
    // Kernel acceptance is not host consumption. Keep the read side alive so a
    // crossing cancellation cannot destroy the host's unread closing receipt.
    const requiresAcknowledgement = start.acknowledgeClosing === true;
    closingSequence = requiresAcknowledgement ? sequence + 1 : undefined;
    const remainingMs = deadline - monotonicNow();
    if (remainingMs > 0) {
      void send({ type: "closing", reason, ...(forcedAtCompletion && { forced: true }) }).then(
        () => {
          // --no-restart can retain an old host across replacement of these workers.
          // Preserve its prior protocol until restart; new hosts always request ACKs.
          if (!requiresAcknowledgement) {
            retirementReady.resolve(true);
          }
        },
        () => retirementReady.resolve(false),
      );
    }
    if (
      remainingMs <= 0 ||
      !(await Promise.race([retirementReady.promise, delay(remainingMs).then(() => false)])) ||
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
    // A write callback only proves kernel acceptance. Keep the exact anchor alive until the
    // host records the authoritative spawn failure and acknowledges it on this same channel.
    await Promise.race([startupErrorAcknowledged.promise, retirementReady.promise]);
    if (subreaper) {
      while (!(descendantsReaped = subreaper.drain("SIGKILL"))) {
        await delay(10, true);
      }
    }
    await closeAuthority("lineage-lost", hardKill);
  };

  const stopTarget = (target: ReleasedProcess): Promise<StopOutcome> => {
    const retryingTarget =
      state === "closing" &&
      waitingTargets?.some(
        (waiting) => waiting.pid === target.pid && waiting.startTime === target.startTime,
      );
    if (state === "closing" && !retryingTarget) {
      return (stopAttempt ??= createDeferredCore<StopOutcome>()).promise;
    }
    const reservation = reservations.get(target.pid);
    if (
      !retainedOwner ||
      (state !== "active" && !retryingTarget) ||
      target.startTime === undefined
    ) {
      return Promise.resolve({
        status: "uncertain",
        reason: "Original process owner or identity unavailable",
      });
    }
    if (!reservation || reservation.startTime !== target.startTime) {
      return isSameLiveProcess(target).then((live): StopOutcome =>
        live === false
          ? { status: "stopped" }
          : { status: "uncertain", reason: "Original process owner or identity unavailable" },
      );
    }
    if (reservation.stopUncertain) {
      reservation.stopping = undefined;
      reservation.stopUncertain = false;
    }
    return (reservation.stopping ??= terminateProcessTarget(target, (signal) =>
      subreaper
        ? subreaper.signalTarget(target.pid, reservation, signal)
        : sendReservedProcessSignal(target.pid, reservation, signal),
    ).then((outcome) => {
      reservation.stopUncertain = outcome.status === "uncertain";
      return outcome;
    }));
  };

  const reportUnconfirmedStop = async (reason: string) => {
    const outcome: StopOutcome = { status: "uncertain", reason };
    unconfirmedStop = outcome;
    stopAttempt?.resolve(outcome);
    await send({ type: "stop-result", outcome });
  };

  const requestCleanup = async (
    reason: Extract<ServiceChildAnchorMessage, { type: "closing" }>["reason"],
    signal: "SIGTERM" | "SIGKILL" = "SIGTERM",
  ) => {
    if (!start || state === "closed") {
      return;
    }
    parentLost ||= reason === "parent-lost";
    const force = signal === "SIGKILL" || (parentLost && start.terminateOnHostLoss === true);
    if (parentLost && start.terminateOnHostLoss && descendantsReaped) {
      lineageClosed = true;
      lineageDone.resolve();
    }
    if (state === "closing") {
      forceCleanup ||= force;
      if (forceCleanup) {
        groupStop?.force();
        forceCleanupRequested.resolve();
      }
      if (!cleanupFailed) {
        return;
      }
    }
    cleanupFailed = false;
    unconfirmedStop = undefined;
    if (start.retainOwnerOnRootExit) {
      stopAttempt = createDeferredCore<StopOutcome>();
    }
    state = "closing";
    wakeRetirement?.();
    forceCleanup ||= force;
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
    if (retainedOwner && !subreaper && !forceCleanup) {
      const targets = [...reservations].flatMap(([pid, reservation]) =>
        reservation.stopping
          ? [{ pid, startTime: reservation.startTime, stopping: reservation.stopping }]
          : [],
      );
      const outcomes = await Promise.race([
        Promise.all(targets.map((target) => target.stopping)),
        forceCleanupRequested.promise.then(() => []),
      ]);
      const unconfirmed = targets.filter((_, index) => outcomes[index]?.status === "uncertain");
      waitingTargets = unconfirmed.length > 0 ? unconfirmed : undefined;
      if (!forceCleanup && unconfirmed.length > 0) {
        await reportUnconfirmedStop(
          "Target cleanup could not be confirmed before stopping the remaining command processes",
        );
      }
      if (unconfirmed.length > 0) {
        await Promise.race([
          (async () => {
            while (
              !(await Promise.all(unconfirmed.map(isSameLiveProcess))).every(
                (live) => live === false,
              )
            ) {
              if (forceCleanup) {
                return;
              }
              await delay(100, true);
            }
          })(),
          forceCleanupRequested.promise,
        ]);
      }
      waitingTargets = undefined;
      unconfirmedStop = undefined;
    }
    const deadline = monotonicNow() + GRACEFUL_CANCEL_TIMEOUT_MS;
    const termGraceDone = delay(GRACEFUL_CANCEL_TIMEOUT_MS);
    if (
      !retainedOwner &&
      !start.ownedWorker &&
      !forceCleanup &&
      rootExit &&
      pendingOutput.size > 0
    ) {
      // Preserve inherited diagnostics after root exit within the same cleanup budget.
      await Promise.race([rootSettledDone.promise, termGraceDone, forceCleanupRequested.promise]);
    }
    if (subreaper) {
      try {
        let reported = false;
        while (!subreaper.drain(forceCleanup || left(deadline) <= 0 ? "SIGKILL" : "SIGTERM")) {
          if (!reported && left(deadline + KILL_CONFIRM_TIMEOUT_MS) <= 0) {
            reported = true;
            await reportUnconfirmedStop("Command descendants did not exit after SIGKILL");
          }
          // Yield so the runtime can consume its one direct root. Adopted children stay
          // with the native wait owner even after the caller gives up waiting.
          await delay(10, true);
        }
        descendantsReaped = true;
        await rootExited.promise;
        await rootResultDelivery;
        await rootSettledDone.promise;
        if (parentLost && start.terminateOnHostLoss) {
          // The vanished host cannot report lineage EOF. Native adoption has
          // already joined every descendant, so no host receipt is needed here.
          lineageClosed = true;
          lineageDone.resolve();
        }
        await lineageDone.promise;
        if (!lineageClosed) {
          throw new Error("native owner lost lineage observation before EOF");
        }
        if (start.ownedWorker && lineageCompletion) {
          let recorded = false;
          try {
            recorded = lineageCompletion.recordNodeWorkerDescendantsReaped(start.cleanupBinding);
          } catch {
            // The live host can still consume this exact kernel proof. A new
            // supervisor must retain custody without the separate durable fact.
          }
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
        // Failed native custody remains owned and unknown. Transport closure must
        // not turn a denied signal or failed durable write into a closing receipt.
        cleanupFailed = true;
        await reportUnconfirmedStop(error instanceof Error ? error.message : String(error));
        await send({
          type: "result-error",
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    if (start.ownedWorker) {
      const settled = Promise.all([rootExited.promise, lineageDone.promise]);
      if (!forceCleanup) {
        process.kill(0, "SIGTERM");
        await Promise.race([settled, termGraceDone, forceCleanupRequested.promise]);
      }
      if (!rootExit) {
        command?.kill("SIGKILL");
      }
      if (!lineageClosed) {
        killOwnedProcessGroupMembers();
      }
      // Nested command relays can outlive the application. Keep their reader alive
      // until they close lineage; killing this observer would discard that custody.
      await settled;
      await rootResultDelivery;
      let lineageRecorded = false;
      if (rootExit && lineageClosed && lineageCompletion) {
        try {
          lineageRecorded = lineageCompletion.recordNodeWorkerLineageSettled(start.cleanupBinding);
        } catch {
          // An unrecorded completion remains unknown to the next node host.
        }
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
        await Promise.race([rootSettledDone.promise, termGraceDone, forceCleanupRequested.promise]);
      }
      await closeAuthority(reason, true);
      return;
    }
    if (!forceCleanup) {
      if (!retainedOwner) {
        signalEscapedDescendants("SIGTERM");
      }
      // The anchor catches its own signal while every command-group member receives it.
      process.kill(0, "SIGTERM");
      await Promise.race([lineageDone.promise, termGraceDone, forceCleanupRequested.promise]);
    }
    if (state !== "closing" || !start) {
      return;
    }
    if (lineageClosed && !rootExit && !forceCleanup) {
      // Cleanup already owns the group. A normal root exit may race lineage EOF,
      // but the short observation window must not replace the configured TERM grace.
      await Promise.race([rootExited.promise, termGraceDone, forceCleanupRequested.promise]);
    }
    if (state !== "closing" || !start) {
      return;
    }
    if (rootExit && !forceCleanup) {
      // Output can outlive lineage and the root. It may preserve the authentic root
      // result only within the existing TERM grace, and KILL must wake this wait.
      await Promise.race([rootSettledDone.promise, termGraceDone, forceCleanupRequested.promise]);
      if (state !== "closing" || !start) {
        return;
      }
    }
    for (;;) {
      // Process and control events can change these facts during the awaited observation.
      if (forceCleanup || !rootExit || pendingOutput.size > 0 || !lineageClosed) {
        break;
      }
      const remainingMs = Math.max(0, left(deadline));
      if (remainingMs <= 0) {
        break;
      }
      // This census only schedules retirement or escalation; it cannot certify closure.
      // The outside-group host must observe kernel group disappearance after we exit.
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
    // Forced retirement needs the same bounded receipt join, even after TERM
    // grace expires. Only the outside-group host can certify extinction after KILL.
    if (!retainedOwner) {
      signalEscapedDescendants("SIGKILL");
    }
    await closeAuthority(reason, true);
  };

  const settleDescendants = async (explicitRelease = false) => {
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
      // Unaccounted processes must not escape: without a census, stop the tree instead.
      void requestCleanup("cancel");
      return;
    }
    if (start.retainOwnerOnRootExit && !explicitRelease && !payloadGroup) {
      if (retainedOwner) {
        return;
      }
      retainedOwner = true;
      closeParentLineage();
      await send({
        type: "survivors",
        survivors: survivors.map((survivor) => {
          if (!subreaper && !survivor.ownedBySupervisor) {
            return survivor;
          }
          const startTime = subreaper
            ? survivor.startTime
            : (getProcessInstanceStartTime(survivor.pid) ?? undefined);
          reservations.set(survivor.pid, { startTime });
          return { ...survivor, ownedBySupervisor: true, startTime };
        }),
      });
      for (const release of releaseOutput) {
        void release();
      }
      const onChildExit = () => wakeRetirement?.();
      if (subreaper) {
        process.on("SIGCHLD", onChildExit);
      }
      try {
        for (;;) {
          if (state !== "active") {
            return;
          }
          descendantsReaped = subreaper?.drain() ?? false;
          if (
            rootExit &&
            pendingOutput.size === 0 &&
            (subreaper
              ? lineageClosed && descendantsReaped
              : hasLiveOwnedProcessGroupMembers() === false)
          ) {
            await closeAuthority(lineageClosed ? "lineage-closed" : "lineage-lost", false);
            return;
          }
          const changed = createDeferredCore();
          const timer = setTimeout(changed.resolve, 1_000);
          wakeRetirement = () => {
            clearTimeout(timer);
            changed.resolve();
          };
          await changed.promise;
          wakeRetirement = undefined;
        }
      } finally {
        process.off("SIGCHLD", onChildExit);
      }
    }
    const targetOutcomes = await Promise.all(
      [...reservations.values()].flatMap((reservation) =>
        reservation.stopping ? [reservation.stopping] : [],
      ),
    );
    if (state !== "active" || targetOutcomes.some((outcome) => outcome.status === "uncertain")) {
      return;
    }
    state = "closed";
    wakeRetirement?.();
    closingSequence = sequence + 1;
    await send({ type: "released", survivors, ...(forcedAtCompletion && { forced: true }) });
    // The receipt is consumed before transport closure, like a closing receipt.
    await Promise.race([retirementReady.promise, delay(GRACEFUL_CANCEL_TIMEOUT_MS)]);
    closeParentLineage();
    ownedLineage?.destroy();
    const drained = Promise.all(releaseOutput.map((release) => release()));
    command.unref();
    const transportClosed =
      control && !control.destroyed ? once(control, "close").catch(() => undefined) : undefined;
    finish(0);
    await Promise.race([transportClosed, delay(GRACEFUL_CANCEL_TIMEOUT_MS)]);
    // The owner exits on its own once the output its survivors still hold closes.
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
        retirementReady.resolve(true);
      }
      return;
    }
    if (state === "closed") {
      return;
    }
    lastHostSequence = message.sequence;
    if (message.type === "launch") {
      launchGrant.resolve();
      return;
    }
    if (message.type === "startup-error-ack") {
      startupErrorAcknowledged.resolve();
      return;
    }
    if (message.type === "lineage-closed") {
      markHostLineageClosed?.();
      return;
    }
    if (message.type === "stdin-end") {
      inputEndRequested = true;
      finishInput?.();
      return;
    }
    if (message.type === "target-stop") {
      void stopTarget(message.target).then((outcome) =>
        send({
          type: "target-stop-result",
          requestSequence: message.sequence,
          outcome,
        }),
      );
      return;
    }
    if (message.type === "release") {
      void settleDescendants(true);
      return;
    }
    if (message.type === "worker-close") {
      if (start.ownedWorker && !command) {
        void requestCleanup("cancel");
      } else if (start.ownedWorker && command?.connected) {
        command.disconnect();
      }
      return;
    }
    if (message.type === "worker-start") {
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
    }
    if (message.signal === "SIGTERM" && state === "closing" && !cleanupFailed && unconfirmedStop) {
      if (waitingTargets && !forceCleanup) {
        const targets = waitingTargets;
        unconfirmedStop = undefined;
        stopAttempt = createDeferredCore<StopOutcome>();
        void Promise.all(targets.map(stopTarget)).then(async (outcomes) => {
          if (
            waitingTargets === targets &&
            !forceCleanup &&
            outcomes.some((outcome) => outcome.status === "uncertain")
          ) {
            await reportUnconfirmedStop(
              "Target cleanup could not be confirmed before stopping the remaining command processes",
            );
          }
        });
      } else {
        void send({ type: "stop-result", outcome: unconfirmedStop });
      }
      return;
    }
    void requestCleanup("cancel", message.signal);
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
    socket.setEncoding("utf8");
    let pending = "";
    socket.on("data", (chunk: string) => {
      pending += chunk;
      for (;;) {
        const newline = pending.indexOf("\n");
        if (newline < 0) {
          break;
        }
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        try {
          // SAFETY: the private host control channel only writes encoded control messages.
          onControlMessage(JSON.parse(line) as ServiceChildControlMessage);
        } catch {
          void requestCleanup("parent-lost");
        }
      }
    });
    const onControlLoss = () => {
      retirementReady.resolve(false);
      if (state !== "closed") {
        void requestCleanup("parent-lost");
      }
    };
    socket.once("end", onControlLoss);
    socket.once("close", onControlLoss);
    socket.once("error", onControlLoss);
    if (process.versions.bun) {
      // Attach readers before adoption; end() must shut down the transport after the ACK.
      // SAFETY: Bun 1.4+ uses this fd overload for its own inherited stdio.
      (socket as Socket & { connect(options: { fd: number }): Socket }).connect({ fd: controlFd });
    }

    if (next.executionIntent === "agent-tool") {
      enterAgentExecCgroup(next.executionScopeKey);
    }
    // Prepare before launch: loading this writer during TERM consumes cleanup grace
    // and can race a source loader's compiler receiving the same group signal.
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
        subreaper = nativeOwner.acquireLinuxChildSubreaper(reservations);
      } catch (error) {
        await reportStartupFailure(error);
        return;
      }
    }
    if (next.type === "prepare") {
      await send({
        type: "prepared",
        ...(next.retainOwnerOnRootExit && !next.detachedPayload
          ? { retainOwnerOnRootExit: true, targetStop: true }
          : {}),
      });
      await Promise.race([launchGrant.promise, retirementReady.promise]);
    }
    if (
      start !== next ||
      control !== socket ||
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
      // Failed Bun spawns have no stdio. Preserve the spawn error before checking lineage.
      await once(command, "spawn");
    } catch (error) {
      await reportStartupFailure(error);
      return;
    }
    const cleanupOnLineageEnd = !start.releaseOnRootExit && !start.detachedPayload;
    const markLineageClosed = () => {
      if (lineageClosed || lineageObservationFailed) {
        return;
      }
      lineageClosed = true;
      lineageDone.resolve();
      wakeRetirement?.();
      if (state === "active" && cleanupOnLineageEnd) {
        // Programs can close inherited descriptors while still running. Keep this
        // observer waiting for the direct child's exit before reclaiming descendants.
        void (async () => {
          await rootExited.promise;
          if (state !== "active") {
            return;
          }
          if (rootSettlementStarted) {
            await rootSettledDone.promise;
          }
          if (state !== "active") {
            return;
          }
          // Root settlement can only complete after output EOF. If lineage is gone
          // while output remains owned by a descendant, cleanup must reclaim the group.
          void requestCleanup("lineage-lost");
        })();
      }
    };
    if (start.lineageFd !== undefined) {
      // Install the notification consumer before releasing the duplicate writer;
      // actual EOF is observed by the host even when this group is killed.
      markHostLineageClosed = markLineageClosed;
      closeInheritedLineage();
    } else {
      // Retained --no-restart hosts still delegate observation to the anchor.
      // SAFETY: without a host descriptor, commandStdio reserves this entry as a pipe.
      const lineage = command.stdio[lineageFd] as Readable | null;
      if (!lineage) {
        await send({ type: "startup-error", error: "command lineage pipe was not created" });
        await requestCleanup("lineage-lost", "SIGKILL");
        return;
      }
      ownedLineage = lineage;
      lineage.once("end", markLineageClosed);
      const markLineageFailed = () => {
        if (lineageClosed || lineageObservationFailed) {
          return;
        }
        lineageObservationFailed = true;
        lineageDone.resolve();
        void requestCleanup("lineage-lost");
      };
      lineage.once("close", () => {
        if (!lineage.readableEnded) {
          markLineageFailed();
        }
      });
      lineage.once("error", markLineageFailed);
      lineage.resume();
    }
    const settleRoot = async () => {
      if (rootSettlementStarted || !rootResultDelivery || pendingOutput.size > 0) {
        return;
      }
      rootSettlementStarted = true;
      await rootResultDelivery;
      rootSettledDone.resolve();
      if (lineageClosed && state === "active" && cleanupOnLineageEnd) {
        await requestCleanup("lineage-lost");
      }
    };
    const outputCommand = command;
    releaseOutput = (["stdout", "stderr"] as const).map((stream) =>
      relayCommandOutput(outputCommand[stream]!, process[stream], () => {
        // Bun may need an explicit half-close; ENOTCONN after its own is harmless.
        shutdownOutput?.(stream === "stdout" ? 1 : 2, 1);
        pendingOutput.delete(stream);
        wakeRetirement?.();
        void settleRoot();
      }),
    );
    if (start.stdinMode !== "inherit" && command.stdin) {
      const destination = command.stdin;
      // EOF and control use independent pipes. Hold EOF until the host explicitly
      // ends input; a dead host must be killed without becoming a protocol reply.
      const endInput = () => {
        if (!start?.terminateOnHostLoss || inputEndRequested) {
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
      // Own EOF explicitly: pipe's default end check initializes global Bun output writers.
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
      void send({
        type: "ready",
        commandPid: command.pid,
        anchorPid: process.pid,
        ...(subreaper ? { treeOwnership: "linux-subreaper" as const } : {}),
      });
    }
    command.once("exit", (code, signal) => {
      rootExit = { code, signal };
      // The host gates public settlement on output EOF, so record the authentic root
      // result before cleanup can hard-close an output-holding descendant.
      rootResultDelivery = send({ type: "root-result", code, signal });
      rootExited.resolve();
      void settleRoot();
      if (start?.releaseOnRootExit && !start.terminateOnHostLoss && state === "active") {
        // Root exit ends foreground ownership. Deliver its result and output tail
        // within the host's completion grace, then hand off what still runs.
        void (async () => {
          await Promise.race([rootSettledDone.promise, delay(ROOT_EXIT_OUTPUT_GRACE_MS)]);
          await rootResultDelivery;
          await settleDescendants();
        })();
      }
      // Worker death retires its scope, but an ordinary command may deliberately
      // leave background descendants. Their lineage still owns natural completion.
      if (subreaper && start?.ownedWorker && state === "active") {
        void requestCleanup("lineage-lost");
      }
    });
  };

  const onParentSignal = () => {
    if (state === "active" || (start && state === "starting")) {
      void requestCleanup("parent-lost");
    }
  };
  process.on("SIGTERM", onParentSignal);
  process.on("SIGINT", onParentSignal);
  process.once("disconnect", () => {
    retirementReady.resolve(false);
    if (state !== "closed") {
      void requestCleanup("parent-lost");
    }
  });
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
      retirementReady.resolve(false);
      void requestCleanup("parent-lost");
    }
  });
}

if (process.argv[2] === "--internal-worker-prewarm") {
  // Warm the host graph, including preparation imports, without acquiring custody.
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
