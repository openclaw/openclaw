import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Duplex, Readable } from "node:stream";
import { prepareChildRuntimeFailure } from "../../infra/child-runtime-viability.js";
import { toErrorObject } from "../../infra/errors.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { sleep } from "../../utils/sleep.js";
import { joinProcessCompletionAndOutput } from "../decoded-output.js";
import { pipeProcessOutput } from "../pipe-output.js";
import {
  createServiceChildControlSender,
  spawnServiceChildRelay,
} from "../spawn-broker/relay-integration.js";
import { createManagedChildStdin } from "./adapters/child-stdin.js";
import { createProcessAdapterEvents } from "./adapters/process-events.js";
import {
  createCleanupExpiryError,
  createServiceChildCleanupDeadline,
} from "./service-child-cleanup-deadline.js";
import { readServiceChildControl } from "./service-child-control-reader.js";
import { isOwnedProcessGroupGone } from "./service-child-group-ownership.js";
import { createOutputRelay } from "./service-child-output-relay.js";
import {
  sendServiceChildMessage,
  type ServiceChildAnchorMessage,
} from "./service-child-protocol.js";
import {
  createPreReadyDiagnosis,
  isTransportCloseError,
  routeControlLine,
  routeRelayMessage,
  unlessTransportClose,
} from "./service-child-relay-diagnostics.js";
import { createServiceChildHandOff } from "./service-child-relay-hand-off.js";
import {
  assertServiceChildSpawn,
  createServiceChildStart,
  grantServiceChildLaunch,
  prepareServiceChildRelay,
  type ServiceChildRelayAdapter,
  type ServiceChildRelayParams,
} from "./service-child-relay-preparation.js";
import {
  createServiceChildRelayRetirement,
  joinStartupFailureCleanup,
  stopServiceChildOwner,
} from "./service-child-relay-retirement.js";
import type { AwaitedStdoutConsumer, ProcessAdapterStartup } from "./types.js";

// The anchor writes its final control byte immediately before it exits, so a
// no-receipt control EOF can precede the child `exit` event by a few ms. Bound
// how long the failure line waits for that exit; never a pre-readiness deadline.
const ANCHOR_EXIT_OBSERVATION_MS = 200;

export function createServiceChildRelayAdapter(
  params: ServiceChildRelayParams & { stdoutConsumption: "awaited" },
): Promise<ProcessAdapterStartup<ServiceChildRelayAdapter & AwaitedStdoutConsumer>>;
export function createServiceChildRelayAdapter(
  params: ServiceChildRelayParams,
): Promise<ProcessAdapterStartup<ServiceChildRelayAdapter>>;
export async function createServiceChildRelayAdapter(
  params: ServiceChildRelayParams,
): Promise<ProcessAdapterStartup<ServiceChildRelayAdapter>> {
  const generation = randomUUID();
  const constructionStartedAt = performance.now();
  using preparation = prepareServiceChildRelay(params);
  const { useWindowsJobAnchor, useLinuxSubreaper, controlFd, lineageFd } = preparation;

  assertServiceChildSpawn(params);
  const { child, cleanup, transportReady } = spawnServiceChildRelay({
    ...preparation.spawn,
    onSpawnCleanup: params.onSpawnCleanup,
  });
  if (transportReady) {
    await transportReady;
  }

  // SAFETY: a defined controlFd was reserved as a pipe in this exact spawn stdio array.
  const control = controlFd === undefined ? null : (child.stdio[controlFd] as Duplex | null);
  // Its reader stays outside the killed process group, including escaped writers.
  // SAFETY: lineageFd was reserved as a pipe in this exact spawn stdio array.
  const lineage = lineageFd === undefined ? null : (child.stdio[lineageFd] as Readable | null);
  if (
    !child.connected ||
    (!useWindowsJobAnchor && (!control || !lineage || !child.stdout || !child.stderr))
  ) {
    stopServiceChildOwner(child, useLinuxSubreaper);
    let error = new Error(
      "service child cleanup identity lost: lifecycle channels were not created",
    );
    error = (await prepareChildRuntimeFailure({ error })) ?? error;
    cleanup.completion.reject(error);
    throw error;
  }
  const events = createProcessAdapterEvents();
  const outputFailure = (stream: "stdout" | "stderr", error: Error) => {
    resultError ??= error;
    events.emitError(error, stream);
    settleWait();
  };
  const stdoutRelay = createOutputRelay(
    child.stdout ?? undefined,
    false,
    params.stdoutConsumption === "awaited"
      ? () => requestedSignal !== "SIGKILL" && kill("SIGKILL")
      : undefined,
    (error) => outputFailure("stdout", error),
  );
  const stderrRelay = createOutputRelay(
    child.stderr ?? undefined,
    Boolean(params.stderrDestination),
    undefined,
    (error) => outputFailure("stderr", error),
  );
  const unpipeStderr =
    child.stderr && params.stderrDestination
      ? pipeProcessOutput(child.stderr, params.stderrDestination, (error) =>
          events.emitError(error, "stderr"),
        )
      : undefined;
  // A pre-`ready` anchor death leaves `observedError=none`: the anchor's own reason is
  // not a process error, a control error, or lineage EOF. Capture the anchor's first
  // stderr line so the no-receipt diagnosis can carry it instead of guessing. Bounded
  // to one line and only meaningful before readiness; a later line is ordinary command
  // output and must not be reattributed to the anchor. Skipped when stderr is piped to a
  // dedicated destination (the consumer there owns the stream).
  const preReady = createPreReadyDiagnosis(
    { child, control, lineage, generation, useLinuxSubreaper, constructionStartedAt },
    params.stderrDestination ? undefined : stderrRelay,
    () => state === "starting",
  );
  if (!params.terminateOnHostLoss) {
    child.stdin?.on("error", (error) => events.emitError(error, "stdin"));
  }

  let state: "starting" | "active" | "closing" | "closed" | "identity-lost" = "starting";
  let commandPid: number | undefined;
  let anchorPid: number | undefined = useLinuxSubreaper ? child.pid : undefined;
  let outboundSequence = 0;
  let inboundSequence = 0;
  let rootResult: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let resultError: Error | undefined;
  let closingReceipt: "process-group" | "linux-subreaper" | undefined;
  let controlError: Error | undefined;
  let childError: Error | undefined;
  let childDisconnected = false;
  let childExited = false;
  const relayExit = createDeferredCore();
  const lineageEnd = createDeferredCore();
  let requestedSignal: "SIGTERM" | "SIGKILL" | undefined;
  let waitError: Error | undefined;
  const startup = createDeferredCore();
  const resultCompletion = createDeferredCore<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>();
  // Failures can arrive before either public wait is requested.
  void startup.promise.catch(() => {});
  const constructionAbort = createDeferredCore<never>();
  void constructionAbort.promise.catch(() => {});
  let startupErrorAckDelivery: Promise<void> | undefined;
  let completionSettled = false;
  void Promise.allSettled([resultCompletion.promise, cleanup.outcome]).then(() => {
    completionSettled = true;
    cleanupDeadline.clear();
  });

  const settleWait = () => {
    retirement.reconcile();
    // Authority loss cannot erase an already observed root result. Output must
    // still drain, while the independent extinction join keeps the failure.
    const error = resultError ?? (rootResult ? undefined : waitError);
    if (error) {
      if (!rootResult && waitError && params.stdoutConsumption === "awaited") {
        // Join accepted output work without waiting for an unowned writer's EOF.
        stdoutRelay.clear();
        child.stdout?.resume();
      }
      resultCompletion.reject(error);
      return;
    }
    if (!rootResult || !stdoutRelay.ended || !stderrRelay.ended) {
      return;
    }
    if (requestedSignal && state !== "closed" && state !== "identity-lost") {
      return;
    }
    resultCompletion.resolve(rootResult);
  };

  // Root result and output EOF cross different channels. Decoder flush listeners were
  // registered first, so settlement observes both final text tails before disposal.
  child.stdout?.once("end", settleWait);
  child.stdout?.once("close", settleWait);
  child.stderr?.once("end", settleWait);
  child.stderr?.once("close", settleWait);

  const loseIdentity = (message: string, options?: ErrorOptions) => {
    if (state === "closed" || state === "identity-lost") {
      return;
    }
    state = "identity-lost";
    waitError = new Error(`service child cleanup identity lost: ${message}`, options);
    try {
      events.emitError(waitError, "process");
    } catch (error) {
      // Observer failure cannot interrupt the authoritative cleanup settlement.
      waitError = toErrorObject(error, "service child cleanup error observer failed");
    }
    if (!commandPid) {
      startup.reject(waitError);
    }
    settleWait();
    cleanup.completion.reject(waitError);
    if (!params.ownedWorker) {
      lineage?.destroy();
    }
    // Release a forced relay's receipt hold without erasing the failed cleanup outcome.
    if (!useWindowsJobAnchor && child.connected) {
      child.disconnect();
    }
  };

  const expireCleanup = () => {
    if (completionSettled) {
      return;
    }
    const error = createCleanupExpiryError(
      {
        closingReceipt: !closingReceipt,
        controlClose: !control?.closed,
        relayExit: !childExited,
        lineageEof: !lineage?.readableEnded,
        extinctionUnconfirmed: state !== "closed",
        stdoutEnd: !stdoutRelay.ended,
        stderrEnd: !stderrRelay.ended,
      },
      {
        generation,
        relayPid: child.pid,
        anchorPid,
        commandPid,
        treeOwnership: useLinuxSubreaper ? "linux-subreaper" : "process-group",
      },
      retirement.diagnostics(),
    );
    // Extinction may already be confirmed while an output pipe remains open.
    // Reject pending results before destroy can turn that missing tail into success.
    resultError ??= error;
    startup.reject(error);
    resultCompletion.reject(error);
    cleanup.completion.reject(error);
    try {
      loseIdentity(error.message);
    } finally {
      control?.destroy();
      if (!params.ownedWorker) {
        lineage?.destroy();
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  };
  const cleanupDeadline = createServiceChildCleanupDeadline({
    enabled: () => !useWindowsJobAnchor && !completionSettled,
    expire: expireCleanup,
    force: () => kill("SIGKILL"),
  });
  const recordControlError = (error: unknown) => {
    // A broken write cannot replace the receipt and native extinction join.
    controlError ??= toErrorObject(error, "service child control delivery failed");
    cleanupDeadline.begin();
  };

  const sendControlMessage = createServiceChildControlSender({
    child,
    getControl: () => control,
    useWindowsJobAnchor,
    startup: startup.promise,
    cleanup: cleanup.completion.promise,
    generation,
    nextSequence: () => ++outboundSequence,
  });

  const handOff = createServiceChildHandOff(child, generation, sendControlMessage, {
    lineage,
    useLinuxSubreaper,
    outputs: [stdoutRelay, stderrRelay],
  });

  const retirement = createServiceChildRelayRetirement({
    child,
    generation,
    nextSequence: () => ++outboundSequence,
    startedAt: () => cleanupDeadline.startedAt!,
    anchorGone: () => {
      try {
        // A native certificate leaves only the retained owner, without PGID authority.
        return useLinuxSubreaper
          ? closingReceipt === "linux-subreaper"
          : anchorPid !== undefined && isOwnedProcessGroupGone(anchorPid);
      } catch {
        return false;
      }
    },
    canRetire: () =>
      (!useLinuxSubreaper || closingReceipt === "linux-subreaper") &&
      state === "closing" &&
      control?.closed === true &&
      lineage?.readableEnded === true &&
      stdoutRelay.ended &&
      stderrRelay.ended &&
      performance.now() < cleanupDeadline.at!,
  });

  lineage?.once("end", () => {
    lineageEnd.resolve();
    retirement.reconcile();
    if (state !== "starting" && state !== "active") {
      return;
    }
    void sendControlMessage({ type: "lineage-closed" }).catch((error: unknown) => {
      // A control channel that is already closed cannot receive this notification,
      // so its write failure carries no new fact: the close itself is what
      // finishPosixAuthority reports, with the full pre-ready diagnosis
      // (readiness=, anchorPid=, ...). Charging the write failure here (identity
      // loss is first-wins) would replace that line with the bare
      // `service child control pipe is closed`. Only a failure on a channel that
      // is still open is news. The Windows Job anchor has no control pipe and
      // keeps its IPC delivery failure authoritative.
      // A transport-level write failure (the peer anchor is already gone) is not
      // news either, even when the local socket is not yet marked destroyed: the
      // close itself is what finishPosixAuthority reports, with the full pre-ready
      // diagnosis. Charging it (identity loss is first-wins) would replace that
      // line with the bare errno text (`write EPIPE`) before it can be built.
      const notificationIsAuthoritative =
        useWindowsJobAnchor ||
        (control !== null && !control.destroyed && !isTransportCloseError(error));
      if ((state === "starting" || state === "active") && notificationIsAuthoritative) {
        loseIdentity(toErrorObject(error, "lineage notification failed").message);
      }
    });
  });
  lineage?.once("error", (error) => loseIdentity("lineage observation failed", { cause: error }));
  lineage?.once("close", () => {
    if (!lineage.readableEnded) {
      loseIdentity("lineage reader closed before EOF");
    }
  });
  lineage?.resume();

  const onConstructionAbort = () => {
    stopServiceChildOwner(child, useLinuxSubreaper);
    // The anchor may still be cleaning its group after relay loss. Keep that
    // uncertainty observable; a later receipt cannot prove this aborted startup extinct.
    loseIdentity("construction aborted");
    constructionAbort.reject(waitError ?? new Error("service child construction aborted"));
  };

  const finishAuthorityClose = (missingReceiptError: () => string) => {
    if (state === "closed" || state === "identity-lost") {
      return;
    }
    if (!closingReceipt) {
      loseIdentity(missingReceiptError());
      return;
    }
    state = "closed";
    if (!rootResult && !resultError && !waitError) {
      rootResult = { code: null, signal: requestedSignal ?? null };
      events.emitExit(rootResult.code, rootResult.signal);
    }
    settleWait();
    cleanup.completion.resolve();
    if (retirement.result) {
      cleanupDeadline.budget?.warn(
        "service child relay required forced retirement; cleanup completed",
      );
    }
  };

  const finishPosixAuthority = async () => {
    // A no-receipt control EOF is charged as identity loss the instant it fires,
    // but the anchor writes its final control byte just before it exits, so that
    // EOF can precede the child `exit` event by a few ms. Give the exit a bounded
    // chance to arrive first so the failure line can tell an anchor crash from a
    // transport split. This only delays the failure line, never a success path or
    // a pre-readiness deadline.
    if ((!closingReceipt || !anchorPid) && !childExited) {
      await Promise.race([relayExit.promise, sleep(ANCHOR_EXIT_OBSERVATION_MS)]);
    }
    // Built lazily: the liveness probe is only meaningful (and only cheap) on the
    // no-receipt failure path, never on a confirmed close.
    // Before `ready`, a transport-close control error (a failed `stdin-end` write, or the
    // socket's own EPIPE) is the close itself, not news: keep the full diagnosis instead.
    const missingReceiptError = () =>
      childError?.message ??
      (state === "starting" && isTransportCloseError(controlError)
        ? undefined
        : controlError?.message) ??
      preReady.describe(state, childExited, childError, controlError, anchorPid, commandPid);
    retirement.reconcile();
    if (state === "closed" || state === "identity-lost") {
      return;
    }
    if (!closingReceipt || !anchorPid) {
      loseIdentity(missingReceiptError());
      return;
    }
    if (useLinuxSubreaper && closingReceipt !== "linux-subreaper") {
      loseIdentity("native owner closed without kernel descendant extinction");
      return;
    }
    // Both contracts join lineage EOF outside the owner. The group contract
    // additionally needs kernel group disappearance after its anchor exits.
    cleanupDeadline.begin();
    if (!lineage?.readableEnded) {
      await Promise.race([lineageEnd.promise, cleanup.completion.promise]);
    }
    if (state !== "closing") {
      return;
    }
    for (;;) {
      retirement.reconcile();
      if (childExited) {
        let extinct = useLinuxSubreaper;
        try {
          // Native mode already supplied its kernel certificate; never probe its PGID.
          extinct ||= isOwnedProcessGroupGone(anchorPid);
        } catch (cause) {
          loseIdentity("owned process group disappearance could not be confirmed", { cause });
          return;
        }
        if (extinct) {
          finishAuthorityClose(missingReceiptError);
          return;
        }
      }
      const remainingMs = cleanupDeadline.at! - performance.now();
      if (remainingMs <= 0 && childExited) {
        expireCleanup();
        return;
      }
      // After the budget expires, the deadline owner's I/O poll can still deliver queued exit.
      await Promise.race([
        ...(remainingMs > 0 ? [sleep(Math.min(100, remainingMs))] : []),
        ...(!childExited ? [relayExit.promise] : []),
        cleanup.completion.promise,
      ]);
      if (state !== "closing") {
        return;
      }
    }
  };

  const handleAnchorMessage = (message: ServiceChildAnchorMessage) => {
    if (message.generation !== generation || message.sequence <= inboundSequence) {
      loseIdentity("stale anchor generation or sequence");
      return;
    }
    inboundSequence = message.sequence;
    if (
      message.type === "prepared" &&
      state === "starting" &&
      (params.initiateSpawn || params.prepareTargetSpawn)
    ) {
      grantServiceChildLaunch({
        params,
        isStarting: () => state === "starting",
        sendControlMessage,
        // Covers the `launch` write and the refusal path's `cancel` write alike.
        onError: unlessTransportClose((error) => loseIdentity(String(error))),
        onRefused: (cause) => {
          // No command exists yet: fail startup and join the anchor's startup-error receipt.
          cleanupDeadline.begin();
          startup.reject(cause);
        },
      });
    } else if (message.type === "ready" && state === "starting") {
      // Ready is not construction-complete: secret delivery can still be
      // blocked. Keep abort protection until the adapter returns.
      if ((message.treeOwnership === "linux-subreaper") !== useLinuxSubreaper) {
        loseIdentity("process owner did not admit the selected ownership contract");
        return;
      }
      commandPid = message.commandPid;
      anchorPid = useLinuxSubreaper ? child.pid : message.anchorPid;
      state = "active";
      startup.resolve();
    } else if (message.type === "root-result") {
      stdin?.destroy?.();
      if (!resultError && !rootResult) {
        rootResult = { code: message.code, signal: message.signal };
        events.emitExit(message.code, message.signal);
      }
      settleWait();
    } else if (message.type === "stdin-closed") {
      stdin?.destroy?.();
    } else if (message.type === "worker-message" && params.ownedWorker) {
      try {
        params.onWorkerMessage?.(message.message);
      } catch {
        // Diagnostic consumers cannot change child supervision.
      }
    } else if (message.type === "result-error") {
      resultError ??= new Error(`service child result unavailable: ${message.error}`);
      settleWait();
    } else if (message.type === "output") {
      if (!(message.stream === "stdout" ? stdoutRelay : stderrRelay).push(message.chunk)) {
        resultError ??= new Error(
          `service child ${message.stream} exceeded its pre-subscription buffer`,
        );
        settleWait();
      }
    } else if (message.type === "output-end") {
      (message.stream === "stdout" ? stdoutRelay : stderrRelay).end();
      settleWait();
    } else if (message.type === "released" && preparation.releaseOnRootExit && state === "active") {
      // Any other hand-off leaves the channel without a closing receipt, which loses identity.
      state = "closed";
      handOff.accept(message.survivors, message.sequence);
      settleWait();
      cleanup.completion.resolve();
    } else if (message.type === "closing") {
      if (state === "closed" || state === "identity-lost") {
        return;
      }
      closingReceipt = message.descendantsReaped === true ? "linux-subreaper" : "process-group";
      state = "closing";
      cleanupDeadline.begin();
      if (useLinuxSubreaper && closingReceipt === "linux-subreaper") {
        retirement.request();
      }
      retirement.reconcile();
      if (control) {
        // Retire cancellation before acknowledging this exact POSIX receipt.
        // The ACK releases the sender, not the independent native extinction join.
        void sendControlMessage({
          type: "closing-ack",
          closingSequence: message.sequence,
        }).catch(recordControlError);
      }
    } else if (message.type === "startup-error") {
      // A failed command never sends ready. Keep its live anchor's identity for
      // the outside-group extinction join without converting it into kill authority.
      anchorPid ??= message.anchorPid;
      cleanupDeadline.begin();
      if (useWindowsJobAnchor || anchorPid !== undefined) {
        startup.reject(Object.assign(new Error(message.error), message.errorDetails));
      } else {
        loseIdentity(message.error);
      }
      startupErrorAckDelivery = sendControlMessage({ type: "startup-error-ack" });
      void startupErrorAckDelivery.catch(
        unlessTransportClose((error) =>
          loseIdentity(toErrorObject(error, "startup error acknowledgement failed").message),
        ),
      );
    }
  };

  if (control) {
    readServiceChildControl(
      control,
      (line) => routeControlLine(line, handleAnchorMessage, loseIdentity),
      () => {
        // Dispatch forced cleanup through the retained anchor before revoking its authority.
        kill("SIGKILL");
        loseIdentity("control pipe pending line exceeded cap");
        stopServiceChildOwner(child, useLinuxSubreaper);
      },
    );
    const finishControl = cleanup.bindAuthorityClose(finishPosixAuthority, (reason) => {
      // Unexpected finalization failures belong to the same cleanup outcome.
      state = "identity-lost";
      waitError = toErrorObject(reason, "service child authority close failed");
      startup.reject(reason);
      settleWait();
      cleanup.completion.reject(reason);
      if (!params.ownedWorker) {
        lineage?.destroy();
      }
      if (child.connected) {
        child.disconnect();
      }
    });
    // The final socket close callback can follow the queued expiry; start the join at EOF.
    control.once("end", finishControl);
    control.once("close", () => {
      if (!control.readableEnded) {
        finishControl();
      }
    });
    control.on("error", recordControlError);
  }

  child.on("message", (raw: unknown) =>
    routeRelayMessage(
      raw,
      useWindowsJobAnchor,
      generation,
      handleAnchorMessage,
      (error) => retirement.recordSignalError(error),
      loseIdentity,
    ),
  );
  child.once("error", (error) => {
    // The direct control pipe may still contain the anchor's authoritative closing receipt.
    childError ??= error;
    events.emitError(error, "process");
  });
  const finishWindowsAuthority = () => {
    if (useWindowsJobAnchor && childDisconnected && childExited) {
      finishAuthorityClose(
        () =>
          childError?.message ?? "Windows service child anchor exited without a closing receipt",
      );
    }
  };
  child.once("disconnect", () => {
    childDisconnected = true;
    finishWindowsAuthority();
  });
  child.once("exit", (code, signal) => {
    childExited = true;
    retirement.observeExit(code, signal);
    relayExit.resolve();
    params.abortSignal?.removeEventListener("abort", onConstructionAbort);
    finishWindowsAuthority();
  });

  const start = createServiceChildStart(params, preparation, generation, Boolean(control));
  const stdin = createManagedChildStdin(
    child.stdin,
    params.terminateOnHostLoss
      ? () => {
          void sendControlMessage({ type: "stdin-end" }).then(
            () => child.stdin?.end(),
            recordControlError,
          );
        }
      : undefined,
    params.terminateOnHostLoss ? (error) => events.emitError(error, "stdin") : undefined,
  );
  params.abortSignal?.addEventListener("abort", onConstructionAbort, { once: true });
  const ready = (async () => {
    using delivery = preparation.transferSecretInput();
    try {
      assertServiceChildSpawn(params, onConstructionAbort);
      await Promise.race([sendServiceChildMessage(child, start), constructionAbort.promise]);
      params.assertCurrent?.();
      const [startupResult, secretDeliveryResult] = await Promise.allSettled([
        startup.promise,
        delivery?.deliverTo(child, { abortSignal: params.abortSignal }),
      ]);
      // Preserve admission failure over the secret pipe it closes as a consequence.
      if (startupResult.status === "rejected") {
        throw await joinStartupFailureCleanup(
          startupResult.reason,
          startupErrorAckDelivery,
          cleanup.promise,
        );
      }
      if (secretDeliveryResult.status === "rejected") {
        throw secretDeliveryResult.reason;
      }
      if (params.input !== undefined && params.prepareInput) {
        await params.prepareInput();
      }
      if (params.abortSignal?.aborted || waitError) {
        throw waitError ?? new Error("service child construction aborted");
      }
      params.assertCurrent?.();
      if (params.input !== undefined) {
        stdin?.write(params.input);
        stdin?.end();
      } else if (params.stdinMode === "pipe-closed") {
        stdin?.end();
      }
    } catch (error) {
      void stdoutRelay.drain();
      unpipeStderr?.();
      void stderrRelay.drain();
      // Ready assigns commandPid after native admission; retain transport for its closing/ACK join.
      stopServiceChildOwner(child, useLinuxSubreaper, commandPid ? kill : undefined);
      throw (await prepareChildRuntimeFailure({ error, started: Boolean(commandPid) })) ?? error;
    } finally {
      params.abortSignal?.removeEventListener("abort", onConstructionAbort);
    }
  })();
  void ready.catch(() => {});

  function kill(signal: NodeJS.Signals = "SIGKILL") {
    if (handOff.receipt) {
      // Released processes are no longer ours to stop.
      return;
    }
    const normalized = signal === "SIGTERM" ? "SIGTERM" : "SIGKILL";
    cleanupDeadline.cancel(normalized);
    if (normalized === "SIGKILL") {
      retirement.request();
    }
    // A closing receipt retires group cancellation, not the retained relay handle.
    // Remember force requests until closure events permit anchor reaping and relay retirement.
    if (state !== "active") {
      return;
    }
    requestedSignal = normalized;
    // The host never converts the diagnostic command PID into group authority.
    void sendControlMessage({
      type: "cancel",
      signal: normalized,
    }).catch((error: unknown) => {
      // Delivery can fail after the anchor has already sent its closing receipt.
      if (state === "active" && !isTransportCloseError(error)) {
        loseIdentity(toErrorObject(error, "service child cancellation failed").message);
      }
    });
  }

  let startGate: Promise<void> | undefined;
  let startGateClosed = false;
  const openStartGate = params.ownedWorker
    ? () => {
        if (startGateClosed || state !== "active" || requestedSignal) {
          return Promise.reject(new Error("worker lifecycle closed before startup"));
        }
        return (startGate ??= sendControlMessage({ type: "worker-start" }));
      }
    : undefined;

  const adapter: ServiceChildRelayAdapter = {
    memoryRootPid: child.pid,
    // The durable worker receipt binds the group owner, which survives application loss.
    get pid() {
      return params.ownedWorker ? anchorPid : commandPid;
    },
    stdin,
    oomScoreWrapperSelected: params.oomScoreWrapperSelected,
    supportsRawOutput: !useWindowsJobAnchor,
    onStdout: stdoutRelay.subscribe,
    ...(stdoutRelay.consume ? { consumeStdout: stdoutRelay.consume } : {}),
    onStderr: stderrRelay.subscribe,
    onExit: events.onExit,
    onError: events.onError,
    wait: async () => {
      // A caller may intentionally ignore one stream; wait still owns draining it.
      const output = stdoutRelay.drain();
      void stderrRelay.drain();
      settleWait();
      return output
        ? await joinProcessCompletionAndOutput(resultCompletion.promise, output)
        : await resultCompletion.promise;
    },
    ...(useLinuxSubreaper ? { treeOwnership: "linux-subreaper" as const } : {}),
    waitForExtinction: () => cleanup.promise.then(() => handOff.receipt),
    ...(preparation.releaseOnRootExit && {
      release: () => handOff.request(state === "active", cleanup.outcome),
    }),
    confirmExtinction: () =>
      state === "closed" ||
      Boolean(
        !useWindowsJobAnchor &&
        !useLinuxSubreaper &&
        anchorPid &&
        childExited &&
        lineage?.readableEnded &&
        stdoutRelay.ended &&
        stderrRelay.ended &&
        isOwnedProcessGroupGone(anchorPid),
      ),
    get cleanupResult() {
      return state === "closed" ? retirement.result : undefined;
    },
    kill,
    openStartGate,
    closeStartGate: params.ownedWorker
      ? () => {
          startGateClosed = true;
          void sendControlMessage({ type: "worker-close" }).catch((error: unknown) => {
            if (state === "active" && !isTransportCloseError(error)) {
              loseIdentity("worker startup channel could not be closed", { cause: error });
            }
          });
        }
      : undefined,
    dispose: () => {
      if (unpipeStderr) {
        unpipeStderr();
        child.stderr?.destroy();
      }
      stdoutRelay.clear();
      stderrRelay.clear();
      events.clear();
    },
  };
  return { adapter, ready };
}
