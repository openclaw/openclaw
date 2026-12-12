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
import type { StopOutcome } from "./process-target-stop.js";
import {
  createCleanupExpiryError,
  createServiceChildCleanupDeadline,
} from "./service-child-cleanup-deadline.js";
import { readServiceChildControl } from "./service-child-control-reader.js";
import { isOwnedProcessGroupGone } from "./service-child-group-ownership.js";
import { createOutputRelay } from "./service-child-output-relay.js";
import {
  readServiceChildMessage,
  type ServiceChildAnchorMessage,
} from "./service-child-protocol.js";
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
  stopServiceChildOwner,
} from "./service-child-relay-retirement.js";
import type { AwaitedStdoutConsumer, ProcessAdapterStartup, ReleasedProcess } from "./types.js";

type CommandTreeSignal = "SIGTERM" | "SIGKILL";
type CommandCleanup = NonNullable<SpawnResult["cleanup"]>;
type RetainedTargetStop = {
  target: ReleasedProcess;
  completion: ReturnType<typeof createDeferredCore<StopOutcome>>;
  outcome?: StopOutcome;
};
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
  if (!params.terminateOnHostLoss) {
    child.stdin?.on("error", (error) => events.emitError(error, "stdin"));
  }

  let state: "starting" | "active" | "closing" | "closed" | "identity-lost" = "starting";
  let retainedOwner = false;
  let stopAttempt =
    preparation.releaseOnRootExit && params.retainOwnerOnRootExit
      ? createDeferredCore<StopOutcome>()
      : undefined;
  let stopUncertain = false;
  let targetStops: Map<number, RetainedTargetStop> | undefined;
  const settleTargetStop = (pending: RetainedTargetStop | undefined, outcome: StopOutcome) => {
    if (pending && !pending.outcome) {
      pending.outcome = outcome;
      pending.completion.resolve(outcome);
    }
  };
  const settleStop = (outcome: StopOutcome) => {
    if (stopAttempt && stopUncertain && outcome.status === "stopped") {
      stopAttempt = createDeferredCore<StopOutcome>();
    }
    stopUncertain = outcome.status === "uncertain";
    stopAttempt?.resolve(outcome);
    for (const pending of targetStops?.values() ?? []) {
      settleTargetStop(pending, outcome);
    }
  };
  const survivors = stopAttempt ? createDeferredCore<ReleasedProcess[] | undefined>() : undefined;
  if (survivors) {
    void cleanup.promise.then(
      () => {
        settleStop(
          handOff.receipt
            ? { status: "uncertain", reason: "Command ownership was released" }
            : { status: "stopped" },
        );
        survivors.resolve(undefined);
      },
      (error: unknown) => {
        settleStop({ status: "uncertain", reason: String(error) });
        survivors.reject(error);
      },
    );
    void survivors.promise.catch(() => {});
  }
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
      !retainedOwner &&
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
      if (state === "starting" || state === "active") {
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

  const finishAuthorityClose = (missingReceiptError: string) => {
    if (state === "closed" || state === "identity-lost") {
      return;
    }
    if (!closingReceipt && !custody?.confirmed) {
      loseIdentity(missingReceiptError);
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
    const missingReceiptError =
      childError?.message ??
      controlError?.message ??
      "anchor channel closed without a matching closing receipt";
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
      loseIdentity(missingReceiptError);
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
    if (message.type === "prepared" && state === "starting" && start.type === "prepare") {
      if (start.retainOwnerOnRootExit && (!message.retainOwnerOnRootExit || !message.targetStop)) {
        cleanupDeadline.begin();
        startup.reject(
          new Error(
            "The command did not start. Update OpenClaw if needed, then restart it where the command runs and try again. Learn more at https://docs.openclaw.ai/install/updating",
          ),
        );
        void sendControlMessage({ type: "cancel", signal: "SIGKILL" }).catch(recordControlError);
        return;
      }
      if (!params.initiateSpawn && !params.prepareTargetSpawn) {
        void sendControlMessage({ type: "launch" }).catch((error: unknown) =>
          loseIdentity(String(error)),
        );
        return;
      }
      grantServiceChildLaunch({
        params,
        isStarting: () => state === "starting" && !(commandOptions && requestedSignal),
        sendControlMessage,
        onError: (error) => loseIdentity(String(error)),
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
    } else if (message.type === "target-stop-result") {
      settleTargetStop(targetStops?.get(message.requestSequence), message.outcome);
    } else if (message.type === "stop-result") {
      settleStop(message.outcome);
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
    } else if (message.type === "survivors" && start.retainOwnerOnRootExit && state === "active") {
      retainedOwner = true;
      survivors!.resolve(message.survivors);
    } else if (message.type === "released" && preparation.releaseOnRootExit && state === "active") {
      if (start.retainOwnerOnRootExit && !handOff.requested) {
        loseIdentity("retained process owner released without a hand-off request");
        return;
      }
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
      void startupErrorAckDelivery.catch((error: unknown) =>
        loseIdentity(toErrorObject(error, "startup error acknowledgement failed").message),
      );
    }
  };

  if (control) {
    readServiceChildControl(
      control,
      (line) => {
        try {
          const message = readServiceChildMessage(JSON.parse(line));
          if (!("sequence" in message)) {
            throw new Error("invalid anchor message");
          }
          handleAnchorMessage(message);
        } catch {
          loseIdentity("invalid anchor message");
        }
      },
      () => {
        // Dispatch forced cleanup through the retained anchor before revoking its authority.
        kill("SIGKILL");
        loseIdentity("control pipe pending line exceeded cap");
        stopServiceChildOwner(child, useLinuxSubreaper || retainedOwner);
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

  child.on("message", (raw: unknown) => {
    const message = readServiceChildMessage(raw);
    if (!message || typeof message !== "object") {
      if (useWindowsJobAnchor) {
        loseIdentity("invalid anchor message");
      }
      return;
    }
    if (useWindowsJobAnchor) {
      if (!("sequence" in message)) {
        loseIdentity("invalid anchor message");
        return;
      }
      handleAnchorMessage(message);
      return;
    }
    if (message.generation !== generation) {
      return;
    }
    if (message.type === "custody-closed") {
      custody?.confirm();
    } else if (message.type === "relay-error") {
      if (!retirement.recordSignalError(new Error(message.error))) {
        loseIdentity(message.error);
      }
    }
  });
  child.once("error", (error) => {
    // The direct control pipe may still contain the anchor's authoritative closing receipt.
    childError ??= error;
    events.emitError(error, "process");
  });
  const finishChildAuthority = () => {
    if (useWindowsJobAnchor && childDisconnected && childExited) {
      finishAuthorityClose(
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
      (commandOptions &&
        !stopUncertain &&
        (requestedSignal === normalized || requestedSignal === "SIGKILL"))
    ) {
      return;
    }
    if (stopAttempt && stopUncertain) {
      stopAttempt = createDeferredCore<StopOutcome>();
      stopUncertain = false;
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
      if (state === "active" || (commandOptions && state === "starting")) {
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
    ...(start.retainOwnerOnRootExit
      ? {
          waitForSurvivors: () => survivors!.promise,
          waitForStop: () => stopAttempt!.promise,
          stopTarget: (target: ReleasedProcess) => {
            const existing = [...(targetStops?.entries() ?? [])].find(
              ([, pending]) =>
                pending.target.pid === target.pid && pending.target.startTime === target.startTime,
            );
            if (requestedSignal) {
              if (existing && !existing[1].outcome) {
                return existing[1].completion.promise;
              }
              if (
                requestedSignal !== "SIGTERM" ||
                !stopUncertain ||
                existing?.[1].outcome?.status !== "uncertain"
              ) {
                return stopAttempt!.promise;
              }
            }
            if (
              !retainedOwner ||
              state !== "active" ||
              handOff.requested ||
              target.startTime === undefined
            ) {
              return Promise.resolve<StopOutcome>({
                status: "uncertain",
                reason: "Original process owner or identity unavailable",
              });
            }
            targetStops ??= new Map();
            if (existing) {
              if (existing[1].outcome?.status !== "uncertain") {
                return existing[1].completion.promise;
              }
              targetStops.delete(existing[0]);
            }
            const completion = createDeferredCore<StopOutcome>();
            const requestSequence = outboundSequence + 1;
            const pending: RetainedTargetStop = { target, completion };
            targetStops.set(requestSequence, pending);
            void sendControlMessage({ type: "target-stop", target }).catch((error: unknown) => {
              recordAuthorityError(error, "target cancellation failed");
              settleTargetStop(pending, { status: "uncertain", reason: String(error) });
            });
            return completion.promise;
          },
        }
      : {}),
    ...(preparation.releaseOnRootExit && {
      release: () => {
        if (!targetStops?.size) {
          return handOff.request(state === "active" && !requestedSignal, cleanup.outcome);
        }
        return Promise.all(
          [...targetStops.values()].map(({ completion }) => completion.promise),
        ).then((outcomes) =>
          outcomes.some((outcome) => outcome.status === "uncertain")
            ? undefined
            : handOff.request(state === "active" && !requestedSignal, cleanup.outcome),
        );
      },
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
            if (state === "active") {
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
