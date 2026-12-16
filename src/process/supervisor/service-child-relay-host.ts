import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { Duplex, Readable } from "node:stream";
import { prepareChildRuntimeFailure } from "../../infra/child-runtime-viability.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { toErrorObject } from "../../infra/errors.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { sleep } from "../../utils/sleep.js";
import { joinProcessCompletionAndOutput } from "../decoded-output.js";
import type { SpawnResult } from "../exec-result.js";
import { pipeProcessOutput } from "../pipe-output.js";
import {
  createServiceChildControlSender,
  spawnServiceChildRelay,
} from "../spawn-broker/relay-integration.js";
import { createProcessAdapterEvents } from "./adapters/process-events.js";
import { getInheritedProcessLineageFds } from "./inherited-process-lineage.js";
import {
  createCleanupExpiryError,
  createServiceChildCleanupDeadline,
} from "./service-child-cleanup-deadline.js";
import { readServiceChildControl } from "./service-child-control-reader.js";
import { isOwnedProcessGroupGone } from "./service-child-group-ownership.js";
import { createOutputRelay } from "./service-child-output-relay.js";
import type { ServiceChildAnchorMessage } from "./service-child-protocol.js";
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
  startServiceChildRelayInput,
  type ServiceChildRelayAdapter,
  type ServiceChildRelayParams,
} from "./service-child-relay-preparation.js";
import {
  createServiceChildRelayRetirement,
  retainServiceChildNativeCustody,
  retireAnchor,
  stopServiceChildOwner,
} from "./service-child-relay-retirement.js";
import type { AwaitedStdoutConsumer, ProcessAdapterStartup } from "./types.js";

// The anchor writes its final control byte immediately before it exits, so a
// no-receipt control EOF can precede the child `exit` event by a few ms. Bound
// how long the failure line waits for that exit; never a pre-readiness deadline.
const ANCHOR_EXIT_OBSERVATION_MS = 200;

type CommandTreeSignal = "SIGTERM" | "SIGKILL";
type CommandCleanup = NonNullable<SpawnResult["cleanup"]>;
type CommandRelayStartup = ProcessAdapterStartup<ServiceChildRelayAdapter> & {
  stdout: Readable | null;
  stderr: Readable | null;
  readonly killed: boolean;
  result: ReturnType<ServiceChildRelayAdapter["wait"]>;
  cleanup: Promise<CommandCleanup>;
};

type CommandRelayOptions = {
  bindOwner?: (owner: ChildProcess) => void;
  signal?: AbortSignal;
  killSignal: CommandTreeSignal;
  forceKillAfterDelay?: number;
};

export function createServiceChildRelayAdapter(
  params: ServiceChildRelayParams & { stdoutConsumption: "awaited" },
): Promise<ProcessAdapterStartup<ServiceChildRelayAdapter & AwaitedStdoutConsumer>>;
export function createServiceChildRelayAdapter(
  params: ServiceChildRelayParams & { prepareTargetSpawn: () => Promise<void> },
  commandOptions: CommandRelayOptions,
): Promise<CommandRelayStartup>;
export function createServiceChildRelayAdapter(
  params: ServiceChildRelayParams,
): Promise<ProcessAdapterStartup<ServiceChildRelayAdapter>>;
export async function createServiceChildRelayAdapter(
  input: ServiceChildRelayParams,
  commandOptions?: CommandRelayOptions,
) {
  const generation = randomUUID();
  const constructionStartedAt = performance.now();
  const params: ServiceChildRelayParams =
    commandOptions && getInheritedProcessLineageFds().length > 0
      ? { ...input, retainNativeCustody: true, releaseOnRootExit: undefined }
      : input;
  using preparation = prepareServiceChildRelay(params);
  const { useWindowsJobAnchor, useLinuxSubreaper, retainNativeCustody, controlFd, lineageFd } =
    preparation;

  if (commandOptions && params.retainNativeCustody && !retainNativeCustody) {
    throw new Error(
      "The job did not start because this build cannot track every process it launches. " +
        "Install and start the full OpenClaw Gateway on Linux, then retry the job there. " +
        "Learn more at https://docs.openclaw.ai/platforms/linux#cli-and-ssh-alternative",
    );
  }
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
    Boolean(commandOptions),
    params.stdoutConsumption === "awaited"
      ? () => requestedSignal !== "SIGKILL" && kill("SIGKILL")
      : undefined,
    (error) => outputFailure("stdout", error),
  );
  const stderrRelay = createOutputRelay(
    child.stderr ?? undefined,
    Boolean(params.stderrDestination || commandOptions),
    undefined,
    (error) => outputFailure("stderr", error),
  );
  commandOptions?.bindOwner?.(child);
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
  const custody = retainNativeCustody
    ? retainServiceChildNativeCustody({
        child,
        generation,
        nextSequence: () => ++outboundSequence,
        onLost: (message) => loseIdentity(message),
      })
    : undefined;
  const relayExit = createDeferredCore();
  const lineageEnd = createDeferredCore();
  let requestedSignal: CommandTreeSignal | undefined;
  let deliveredSignal: CommandTreeSignal | undefined;
  let killed = false;
  const abortCommand = () => kill(commandOptions?.killSignal);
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
    commandOptions?.signal?.removeEventListener("abort", abortCommand);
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
      if (commandOptions) {
        constructionAbort.reject(waitError);
      }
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
    if (commandOptions) {
      constructionAbort.reject(error);
    }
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
  const skipRetire = Boolean(custody || commandOptions);
  const cleanupDeadline = createServiceChildCleanupDeadline({
    enabled: () => !useWindowsJobAnchor && !completionSettled,
    expire: expireCleanup,
    force: (hard) =>
      hard ? retireAnchor(child, anchorPid, state, skipRetire, control, loseIdentity) : kill(),
  });
  const recordControlError = (error: unknown) => {
    // A broken write cannot replace the receipt and native extinction join.
    controlError ??= toErrorObject(error, "service child control delivery failed");
    cleanupDeadline.begin();
  };
  const recordAuthorityError = (error: unknown, fallback: string) =>
    custody ? recordControlError(error) : loseIdentity(toErrorObject(error, fallback).message);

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
          ? retainNativeCustody
            ? custody!.confirmed
            : closingReceipt === "linux-subreaper"
          : anchorPid !== undefined && isOwnedProcessGroupGone(anchorPid);
      } catch {
        return false;
      }
    },
    canRetire: () =>
      (!useLinuxSubreaper || closingReceipt === "linux-subreaper") &&
      (!custody || custody.confirmed) &&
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
        recordAuthorityError(error, "lineage notification failed");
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
    if (!closingReceipt && !custody?.confirmed) {
      loseIdentity(missingReceiptError());
      return;
    }
    state = "closed";
    if (!commandPid && requestedSignal) {
      const error = new Error("Command stopped during startup");
      startup.reject(error);
      constructionAbort.reject(error);
    }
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
    if (custody) {
      cleanupDeadline.begin();
      // A lost anchor receipt is recoverable only through the independent
      // subreaper's kernel extinction certificate, never PID/group absence.
      await custody.wait(cleanup.completion.promise);
      if (waitError) {
        return;
      }
      if (!closingReceipt) {
        state = "closing";
        // Certified cancellation keeps the existing requested-signal result;
        // unexpected anchor loss must not invent a successful command result.
        if (!rootResult && !requestedSignal) {
          resultError ??= new Error("service child anchor exited before its command result");
          startup.reject(resultError);
          settleWait();
        }
      }
    }
    if ((!closingReceipt && !custody?.confirmed) || !anchorPid) {
      loseIdentity(missingReceiptError());
      return;
    }
    if (useLinuxSubreaper && closingReceipt !== "linux-subreaper" && !custody?.confirmed) {
      loseIdentity("native owner closed without kernel descendant extinction");
      return;
    }
    // Both contracts join lineage EOF outside the owner. The group contract
    // additionally needs kernel group disappearance after its anchor exits.
    cleanupDeadline.begin();
    if (!lineage?.readableEnded) {
      // Like expiry, let one I/O poll deliver a queued EOF before giving up.
      const lineageBound = createDeferredCore();
      const lineageWaitMs = cleanupDeadline.lineageWaitMs;
      const boundTimer =
        lineageWaitMs === undefined
          ? undefined
          : setTimeout(() => setImmediate(() => lineageBound.resolve()), lineageWaitMs);
      await Promise.race([
        lineageEnd.promise,
        cleanup.completion.promise,
        lineageBound.promise,
      ]).finally(() => clearTimeout(boundTimer));
      if (!lineage?.readableEnded && state === "closing") {
        expireCleanup();
        return;
      }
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
        isStarting: () => state === "starting" && !(commandOptions && requestedSignal),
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
      anchorPid = useLinuxSubreaper && !retainNativeCustody ? child.pid : message.anchorPid;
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
      if (message.forced) {
        deliveredSignal = "SIGKILL";
      }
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
      if (message.forced) {
        deliveredSignal = "SIGKILL";
      }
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
      () => custody?.confirm(),
    ),
  );
  child.once("error", (error) => {
    // The direct control pipe may still contain the anchor's authoritative closing receipt.
    childError ??= error;
    events.emitError(error, "process");
  });
  const finishChildAuthority = () => {
    if (useWindowsJobAnchor && childDisconnected && childExited) {
      finishAuthorityClose(
        () =>
          childError?.message ?? "Windows service child anchor exited without a closing receipt",
      );
    }
  };
  child.once("disconnect", () => {
    childDisconnected = true;
    finishChildAuthority();
  });
  child.once("exit", (code, signal) => {
    childExited = true;
    retirement.observeExit(code, signal);
    relayExit.resolve();
    params.abortSignal?.removeEventListener("abort", onConstructionAbort);
    finishChildAuthority();
  });

  const start = createServiceChildStart(params, preparation, generation, Boolean(control));
  if (commandOptions) {
    start.detachedPayload = true;
  }
  const { stdin, ready } = startServiceChildRelayInput({
    params,
    preparation,
    child,
    start,
    startup: startup.promise,
    constructionAbort: constructionAbort.promise,
    cleanup: cleanup.promise,
    onConstructionAbort,
    getStartupAcknowledgement: () => startupErrorAckDelivery,
    getWaitError: () => waitError,
    hasCommand: () => Boolean(commandPid),
    sendControl: sendControlMessage,
    onControlError: recordControlError,
    onInputError: (error) => {
      events.emitError(error, "stdin");
      if (commandOptions && !hasErrnoCode(error, "EPIPE")) {
        resultError ??= error;
        settleWait();
      }
    },
    retire: () => {
      void stdoutRelay.drain();
      unpipeStderr?.();
      void stderrRelay.drain();
      stopServiceChildOwner(child, useLinuxSubreaper, commandPid ? kill : undefined);
    },
  });
  void ready.catch(() => {});

  function kill(signal: NodeJS.Signals = "SIGKILL") {
    if (handOff.receipt) {
      return;
    }
    const normalized = signal === "SIGTERM" ? "SIGTERM" : "SIGKILL";
    const starting = commandOptions && state === "starting";
    const active = (state === "active" || starting) && !custody?.confirmed;
    if (starting) {
      cleanupDeadline.begin();
    }
    cleanupDeadline.cancel(normalized, active ? commandOptions?.forceKillAfterDelay : undefined);
    if (normalized === "SIGKILL") {
      retirement.request();
    }
    // A closing receipt retires group cancellation, not the retained relay handle.
    // Remember force requests until closure events permit anchor reaping and relay retirement.
    if (
      !active ||
      (commandOptions && (requestedSignal === normalized || requestedSignal === "SIGKILL"))
    ) {
      return;
    }
    requestedSignal = normalized;
    if (commandOptions) {
      killed ||= commandPid !== undefined && !rootResult;
      stdin?.destroy?.();
    }
    const sent = () => {
      if (deliveredSignal !== "SIGKILL") {
        deliveredSignal = normalized;
      }
    };
    if (custody && normalized === "SIGKILL") {
      // Kill only the retained inner anchor. The outside owner must survive
      // long enough to adopt, terminate and reap its descendants.
      void custody.force().then(sent, recordControlError);
      return;
    }
    // The host never converts the diagnostic command PID into group authority.
    void sendControlMessage({
      type: "cancel",
      signal: normalized,
    }).then(sent, (error: unknown) => {
      // Delivery can fail after the anchor has already sent its closing receipt.
      if (
        (state === "active" || (commandOptions && state === "starting")) &&
        !isTransportCloseError(error)
      ) {
        recordAuthorityError(error, "service child cancellation failed");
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
  if (!commandOptions) {
    return { adapter, ready };
  }
  commandOptions.signal?.addEventListener("abort", abortCommand, { once: true });
  if (commandOptions.signal?.aborted) {
    abortCommand();
  }
  const exited = ready.then(() => adapter.wait());
  const completion = exited
    .then(
      ({ code, signal }) => code === 0 && !signal && stdoutRelay.ended && stderrRelay.ended,
      () => false,
    )
    .then(async (cleanExit): Promise<CommandCleanup> => {
      try {
        if (!requestedSignal && state !== "closed") {
          if (cleanExit) {
            await handOff.request(state === "active", cleanup.outcome);
          }
          if (!handOff.receipt && !closingReceipt && !custody?.confirmed) {
            kill("SIGKILL");
          }
        }
        await cleanup.promise;
        return deliveredSignal === "SIGKILL"
          ? "forced"
          : deliveredSignal
            ? "cooperative"
            : "normal";
      } catch {
        return "uncertain";
      } finally {
        adapter.dispose();
      }
    });
  const result = exited.catch(async (error: unknown) => {
    if ((rootResult || requestedSignal) && (await completion) === "uncertain") {
      return rootResult ?? { code: null, signal: null };
    }
    throw error;
  });
  void result.catch(() => {});
  return {
    adapter,
    ready,
    stdout: child.stdout,
    stderr: child.stderr,
    get killed() {
      return killed;
    },
    result,
    cleanup: completion,
  } satisfies CommandRelayStartup;
}
