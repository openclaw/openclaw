/**
 * The one owner that wakes a chat for results it is owed.
 *
 * A result is a stored row (see owed.ts). This file only decides when to start a turn for it.
 * Each requester in a chat has one loop: take what is waiting, start one turn, look at the row
 * again. One requester who cannot start therefore never delays another.
 * A turn that fails before it reads the row changes nothing; the loop tries again later.
 * Nothing here is saved. After a restart, startup hands the stored rows back to wakeForOwed.
 */
import type { ModelRef } from "../agents/model-ref-shared.js";
import { isAgentRunRestartAbortReason } from "../agents/run-termination.js";
import { endsResultRetries } from "../auto-reply/reply/result-retry-policy.js";
import type {
  SessionEventOptions,
  SessionEventOutcome,
  SessionEventTarget,
} from "../auto-reply/reply/session-event-contract.js";
import {
  combineSessionEventTargetsForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import type { SessionPendingInputEndCause } from "../config/sessions/session-pending-input-end-cause.types.js";
import { sleepWithAbort } from "../infra/backoff.js";
import {
  runWithChildDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  createExecRequestOwner,
  holdExecRequestOwners,
  readExecRequestOwners,
  withExecRequestOwners,
  type ExecRequestOwner,
} from "../infra/exec-request-context.js";
import { isPermanentDeliveryError } from "../infra/outbound/delivery-queue-recovery-policy.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { channelRouteDedupeKey } from "../plugin-sdk/channel-route.js";
import {
  bindGatewayContextResolver,
  getSharedGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  getGatewayRestartDrainSignal,
  tryBeginGatewayIndependentRootWorkAdmission,
  waitForGatewayRestartFenceSettlement,
} from "../process/gateway-work-admission.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { fold, mayOweAgain, owe, readPendingOwed, withhold, type Owed } from "./owed.js";
import { isSubagentSessionKey } from "./session-key-utils.js";
import {
  resolvePendingInputEndCause,
  resolveStoppedResultEndCause,
} from "./user-turn-transcript-processing.js";

/** Results that finish close together share one turn. */
const SETTLE_MS = 1_000;
const MAX_RETRY_MS = 60_000;
const MAX_TURN_CHARS = 32_000;
const MAX_FAILED_TURN_RETRIES = 5;
const FAILED_TURN_RETRY_ID = /:retry-(\d+)$/u;

type Admission = { target: SessionEventTarget; release?: () => void };
/** Results of one requester that need a new permission check share it within an attempt. */
type ShareAdmission = (
  requester: object | string,
  check: () => Promise<Admission>,
) => Promise<Admission>;

export type OwedWake = {
  owed: Owed;
  diagnosticTrace?: DiagnosticTraceContext;
  /** Whose permission the turn needs. Results that share a turn keep their order. */
  requester: string;
  model?: ModelRef;
  /**
   * Checks permission and returns where the turn may run. Called again for every attempt.
   * Results that pass the same function share one check.
   */
  admit: (share: ShareAdmission) => Promise<Admission>;
  options?: Pick<SessionEventOptions, "deliveryContext" | "resumesRunId">;
  onStartFailed?: () => void;
  /** The session the result came from; Stop looks for it there. */
  sessionId: string;
  startedBy?: ResultReader;
};

type ResultReader = { canRead?: boolean };

type OwedWakeReceipt = {
  /** Takes the result back, for example because the agent already read it. */
  withdraw: () => boolean;
  /** True once a turn has read the result; false if it was withheld or is left for a restart. */
  settled: Promise<boolean>;
};

/** One producer's claim on a waiting result. Folded results carry the claims of all their parts. */
type Part = {
  text?: string;
  startedBy?: ResultReader;
  withdrawn: boolean;
  done?: true;
  settled: Deferred<boolean>;
  onStartFailed?: () => void;
};
class TurnDeferredError extends Error {}
type Waiting = Omit<OwedWake, "admit" | "startedBy"> & {
  /** The checks of every folded part. Each attempt runs them all, so a retry never gains rights. */
  admits: ReadonlySet<OwedWake["admit"]>;
  /**
   * After a restart the run that started the command is gone. This lets Stop find its result.
   * The turn only gets its stop signal: a turn without owners knows its result was recovered.
   */
  standIn?: ExecRequestOwner;
  parts: Part[];
  releaseRequest: () => void;
  /** The loop is working on it, so only the loop may end it: its row may already hold others. */
  taken?: boolean;
  folding?: Folding;
  takenByRun?: object;
  cancelTurn?: () => boolean;
  saving?: Promise<void>;
  outcome?: SessionEventOutcome;
};

type Folding = { others: Waiting[]; owed: Owed; passedOne?: boolean };

/** The permissions one attempt holds. */
export function openAdmissions() {
  const held: Admission[] = [];
  const shared = new Map<object | string, Promise<Admission>>();
  const hold = async (check: Promise<Admission>) => {
    const admission = await check;
    held.push(admission);
    return admission;
  };
  const share: ShareAdmission = (requester, check) => {
    const admission = shared.get(requester) ?? hold(check());
    shared.set(requester, admission);
    return admission;
  };
  return {
    admit: async (admit: OwedWake["admit"]) => (await hold(admit(share))).target,
    release: () => held.splice(0).forEach((admission) => admission.release?.()),
  };
}

const log = createSubsystemLogger("sessions/wake");
/** Loops by Gateway start: a restart inside this process must not join a loop of the old Gateway. */
const loopsByGateway = new WeakMap<AbortSignal, Map<string, Waiting[]>>();
const listsByRun = new WeakMap<ResultReader, Set<Waiting[]>>();
const listsWithoutLoop = new WeakSet<Waiting[]>();

export function wakeForOwed(wake: OwedWake): OwedWakeReceipt {
  const key = JSON.stringify([
    wake.owed.to.storePath,
    wake.owed.to.agentId,
    wake.owed.to.sessionKey,
    wake.requester,
  ]);
  const part: Part = {
    withdrawn: false,
    settled: createDeferredCore(),
    onStartFailed: wake.onStartFailed,
  };
  const gateway = getGatewayRestartDrainSignal();
  const loops = loopsByGateway.get(gateway) ?? new Map<string, Waiting[]>();
  loopsByGateway.set(gateway, loops);
  const waiting = loops.get(key) ?? [];
  // Startup may scan a chat twice; the same result must not be folded into itself.
  const same = waiting.find((item) => item.owed.id === wake.owed.id);
  if (same) {
    same.parts.push(part);
  } else {
    part.text = wake.owed.text;
    part.startedBy = wake.startedBy;
    const { agentId, storePath, sessionKey } = wake.owed.to;
    const runId = wake.owed.originFacts?.sourceRunId;
    const owners = readExecRequestOwners(wake.options ?? {});
    const standIn = owners?.length
      ? undefined
      : createExecRequestOwner({
          agentId,
          storePath,
          sessionKey,
          sessionId: wake.sessionId,
          runId,
        });
    const { admit, startedBy: _startedBy, ...rest } = wake;
    const requestOwners = standIn ? [standIn] : (owners ?? []);
    const item: Waiting = {
      ...rest,
      admits: new Set([admit]),
      standIn,
      parts: [part],
      // Stop saves its decision at once; the loop may be asleep and only tidies up afterwards.
      releaseRequest: holdExecRequestOwners(
        requestOwners,
        async () => {
          await item.saving?.catch(() => {});
          await withhold(item.owed, stopCause(requestOwners));
        },
        gateway,
      ),
    };
    waiting.push(item);
  }
  if (wake.startedBy) {
    const lists = listsByRun.get(wake.startedBy) ?? new Set();
    listsByRun.set(wake.startedBy, lists.add(waiting));
  }
  if (!loops.has(key)) {
    loops.set(key, waiting);
    void runInDetachedAsyncContext(() => wakeUntilEmpty(waiting, gateway, () => loops.delete(key)));
  }
  return { withdraw: () => withdraw(waiting, part), settled: part.settled.promise };
}

export function takeOwedForRun(run: ResultReader) {
  const lists = getGatewayRestartDrainSignal().aborted ? undefined : listsByRun.get(run);
  for (const waiting of lists ?? []) {
    const items: Waiting[] = [];
    let text = "";
    const joined = new Set(waiting.flatMap(({ folding }) => folding?.others ?? []));
    for (const item of waiting) {
      if (isStopped(item) || joined.has(item)) {
        continue;
      }
      const own = textFor(run, item);
      const isFull = items.length > 0 && text.length + 1 + (own ?? "").length > MAX_TURN_CHARS;
      if (own === undefined || isFull) {
        break;
      }
      text = items.length > 0 ? `${text}\n${own}` : own;
      items.push(item);
    }
    const [first] = items;
    if (first) {
      const message = {};
      const parts = items.flatMap(partsOf);
      for (const item of items) {
        item.takenByRun = message;
      }
      return {
        id: first.owed.id,
        text,
        isUnread: () => !parts.every(isOver),
        confirm: () => confirmRead(waiting, parts),
      };
    }
  }
  return undefined;
}

function textFor(run: ResultReader, item: Waiting): string | undefined {
  if (item.folding?.passedOne) {
    return undefined;
  }
  const unread = partsOf(item).filter((part) => part.text !== undefined && !isOver(part));
  return unread.length > 0 && unread.every((part) => part.startedBy === run)
    ? unread.map((part) => part.text).join("\n")
    : undefined;
}

async function confirmRead(waiting: Waiting[], parts: readonly Part[]) {
  for (const part of parts) {
    part.done = true;
    part.settled.resolve(true);
  }
  for (const item of waiting.filter(wasRead)) {
    await withhold(item.owed, "failed", "interrupted").then(
      () => item.taken || finish(waiting, item, true),
      logStillSaved(item),
    );
    item.cancelTurn?.();
  }
}

export function releaseOwedOfRun(run: ResultReader) {
  const lists = [...(listsByRun.get(run) ?? [])];
  listsByRun.delete(run);
  lists.filter((waiting) => listsWithoutLoop.has(waiting)).forEach(letGo);
}

/** A restart request can still be turned down, so wait for the decision before giving up. */
async function isShuttingDown(gateway: AbortSignal): Promise<boolean> {
  await waitForGatewayRestartFenceSettlement();
  return gateway.aborted;
}

async function wakeUntilEmpty(waiting: Waiting[], gateway: AbortSignal, onEnd: () => void) {
  let delayMs = SETTLE_MS;
  while (waiting.length > 0) {
    // The Gateway is not idle while a turn is about to start. A later retry must not keep it busy.
    using work = new DisposableStack();
    if (delayMs === SETTLE_MS) {
      const admission = tryBeginGatewayIndependentRootWorkAdmission("session:wake");
      work.defer(() => admission?.release());
    }
    // A shutdown ends the sleep early; the next line sees it.
    await sleepWithAbort(delayMs, gateway, { ref: delayMs === SETTLE_MS }).catch(() => {});
    const stopping = await isShuttingDown(gateway);
    const head = waiting[0];
    if (!head || stopping) {
      break;
    }
    try {
      head.taken = true;
      await wakeOnce(waiting, head, gateway, () => work.dispose());
      delayMs = SETTLE_MS;
    } catch (error) {
      for (const item of waiting) {
        item.taken = false;
        if (!(error instanceof TurnDeferredError)) {
          item.parts.forEach((part) => part.onStartFailed?.());
        }
      }
      // Once the wait stops growing, the reason has been logged often enough.
      if (delayMs < MAX_RETRY_MS) {
        delayMs = Math.min(delayMs * 2, MAX_RETRY_MS);
        log.warn(
          `result ${head.owed.id} is still waiting (${formatErrorMessage(error)}); trying again in ${delayMs / 1_000}s`,
        );
      }
    }
  }
  // In the same step as the last check, so that a new result starts a new loop.
  onEnd();
  listsWithoutLoop.add(waiting);
  letGo(waiting);
}

async function saveOwed(item: Waiting): Promise<void> {
  item.saving = owe(item.owed);
  await item.saving;
  item.saving = undefined;
}

async function oweAgain(item: Waiting): Promise<boolean> {
  const again = item.outcome && afterFailedTurn(item.owed, item.outcome);
  const allowed = again && (await mayOweAgain(item.owed));
  item.outcome = undefined;
  if (!again || !allowed || isStopped(item)) {
    return false;
  }
  item.owed = again;
  await saveOwed(item);
  return true;
}

const isAnswered = (outcome?: SessionEventOutcome) =>
  outcome?.status === "completed" || outcome?.answered === true;

const failedTurnsOf = (owed: Owed) => Number(FAILED_TURN_RETRY_ID.exec(owed.id)?.[1] ?? 0);

function afterFailedTurn(owed: Owed, outcome: SessionEventOutcome): Owed | undefined {
  const retry = failedTurnsOf(owed) + 1;
  if (
    outcome.status !== "failed" ||
    outcome.retryable === false ||
    outcome.answered ||
    outcome.interruptedByRestart === true ||
    endsResultRetries(outcome.errorReason) ||
    isPermanentDeliveryError(outcome.deliveryError ?? "") ||
    retry > MAX_FAILED_TURN_RETRIES
  ) {
    return undefined;
  }
  return {
    ...owed,
    id: `${owed.id.replace(FAILED_TURN_RETRY_ID, "")}:retry-${retry}`,
    text:
      retry === 1
        ? `Your last turn with this result failed. Check what it already did before you continue.\n${owed.text}`
        : owed.text,
  };
}

/** Returns when the head result is read or withheld. Throws when it should stay owed. */
async function wakeOnce(
  waiting: Waiting[],
  head: Waiting,
  gateway: AbortSignal,
  onHandedOver: () => void,
): Promise<void> {
  const admissions = openAdmissions();
  try {
    if (!(await refresh(waiting, head))) {
      return;
    }
    const target = await gather(waiting, head, admissions, gateway);
    if (!target) {
      return;
    }
    if (isStopped(head)) {
      return await endStopped(waiting, head);
    }
    if (gateway.aborted) {
      return;
    }
    const turn = runWithChildDiagnosticTraceContext(head.diagnosticTrace, () =>
      runTurn(head, target),
    );
    // From here on the turn counts as work itself.
    onHandedOver();
    const outcome = await turn;
    const stopping = await isShuttingDown(gateway);
    head.outcome = outcome;
    const unread = await readPendingOwed(head.owed);
    if (!unread && (await oweAgain(head))) {
      throw new Error(outcome.error ?? "the turn failed");
    }
    head.outcome = undefined;
    if (!unread || (stopping && isAnswered(outcome))) {
      return finish(waiting, head, isAnswered(outcome));
    }
    if (stopping) {
      return;
    }
    if (isStopped(head)) {
      return await endStopped(waiting, head);
    }
    if (outcome.admissionDeferred) {
      throw new TurnDeferredError(outcome.error ?? "the turn did not start");
    }
    if (outcome.status === "completed") {
      // The turn ran and refused the result. Asking again would only repeat that turn.
      return await end(waiting, head, "failed", "interrupted");
    }
    if (outcome.status === "cancelled") {
      return await end(waiting, head, "user-stop");
    }
    if (outcome.retryable === false) {
      // For example, the chat was archived.
      return await end(waiting, head, "failed");
    }
    throw new Error(outcome.error ?? "the turn did not start");
  } catch (error) {
    const cause = resolvePendingInputEndCause(undefined, error);
    if (gateway.aborted || cause === undefined || cause === "failed") {
      throw error;
    }
    await end(waiting, head, cause);
  } finally {
    admissions.release();
  }
}

/** Reads the row again: it may have been read, withdrawn or stopped while it waited. */
async function refresh(waiting: Waiting[], item: Waiting): Promise<boolean> {
  if (isStopped(item)) {
    await endStopped(waiting, item);
    return false;
  }
  if (item.saving) {
    await saveOwed(item);
  }
  const stored = await readPendingOwed(item.owed);
  const answered = isAnswered(item.outcome);
  if (!stored && !(await oweAgain(item))) {
    finish(waiting, item, answered);
    return false;
  }
  if (stored && item.folding && stored.text !== item.owed.text) {
    absorb(waiting, item, item.folding);
  } else {
    item.folding = undefined;
    item.owed = stored ?? item.owed;
  }
  if (isStopped(item)) {
    await endStopped(waiting, item);
    return false;
  }
  return true;
}

function join(first: Owed, next: Owed): Owed {
  const [facts, nextFacts] = [first.originFacts, next.originFacts];
  const sharedRuns =
    facts?.sharedRuns ||
    nextFacts?.sharedRuns ||
    new Set([facts?.sourceRunId, nextFacts?.sourceRunId]).size > 1;
  return {
    ...first,
    ...(sharedRuns ? { originFacts: { ...facts, sharedRuns } } : {}),
    text: `${first.text}\n${next.text}`,
    restartTraceparent: first.restartTraceparent ?? next.restartTraceparent,
  };
}

function absorb(waiting: Waiting[], head: Waiting, { others, owed, passedOne }: Folding) {
  head.folding = undefined;
  head.owed = owed;
  for (const item of others) {
    head.admits = new Set([...head.admits, ...item.admits]);
    head.parts.push(...item.parts);
    item.releaseRequest();
    remove(waiting, item);
  }
  if (passedOne) {
    head.parts.forEach((part) => (part.startedBy = undefined));
  }
}

/** One target with only the rights that every part has. */
function combine(targets: readonly SessionEventTarget[]): SessionEventTarget {
  const [only, ...rest] = targets;
  if (only && rest.length === 0) {
    return only;
  }
  const target = combineSessionEventTargetsForHost(targets);
  bindGatewayContextResolver(target, getSharedGatewayContextResolver(targets));
  return target;
}

/**
 * Checks permission, then folds the results that may share this turn into the first one.
 * Returns nothing when the result was withheld.
 */
async function gather(
  waiting: Waiting[],
  head: Waiting,
  admissions: ReturnType<typeof openAdmissions>,
  gateway: AbortSignal,
): Promise<SessionEventTarget | undefined> {
  const ask = async (admits: Iterable<OwedWake["admit"]>) => {
    const targets: SessionEventTarget[] = [];
    for (const admit of admits) {
      targets.push(await admissions.admit(admit));
    }
    return targets;
  };
  const admits = new Set(head.admits);
  let targets = await ask(admits);
  let target: SessionEventTarget;
  try {
    target = combine(targets);
  } catch (error) {
    const cause = resolvePendingInputEndCause(undefined, error);
    if (gateway.aborted || cause === undefined) {
      throw error;
    }
    // The saved row holds all the parts and cannot be split again, so asking again cannot help.
    log.warn(`result ${head.owed.id} cannot be delivered (${formatErrorMessage(error)})`);
    await end(waiting, head, cause);
    return undefined;
  }
  const others: Waiting[] = [];
  const folding: Folding = (head.folding = { others, owed: head.owed });
  let passedOne = false;
  const isBarred = (item: Waiting) =>
    !sharesReader(head, item) || (passedOne && readerOf(item) !== undefined);
  for (const item of waiting.filter((candidate) => candidate !== head)) {
    if (!sharesTurn(head, item)) {
      passedOne = true;
      continue;
    }
    if (isBarred(item)) {
      break;
    }
    if (!(await refresh(waiting, item))) {
      continue;
    }
    if (folding.owed.text.length + 1 + item.owed.text.length > MAX_TURN_CHARS) {
      break;
    }
    const unchecked = [...item.admits].filter((admit) => !admits.has(admit));
    try {
      const next = [...targets, ...(await ask(unchecked))];
      if (isStopped(item)) {
        continue;
      }
      if (isBarred(item)) {
        break;
      }
      if (unchecked.length > 0) {
        target = combine(next);
        targets = next;
      }
    } catch {
      // It gets its own turn, which reports what is wrong with it.
      break;
    }
    folding.passedOne = passedOne;
    unchecked.forEach((admit) => admits.add(admit));
    item.taken = true;
    folding.owed = join(folding.owed, item.owed);
    others.push(item);
  }
  if (others.length === 0 || isStopped(head) || head.parts.every(isOver)) {
    head.folding = undefined;
    return target;
  }
  await fold(
    folding.owed,
    others.map((item) => item.owed),
  );
  absorb(waiting, head, folding);
  return target;
}

const turnKey = ({ owed, options, standIn, model }: Waiting) =>
  JSON.stringify([
    owed.kind,
    model,
    standIn || isSubagentSessionKey(owed.to.sessionKey) ? owed.originFacts?.sourceRunId : undefined,
    options?.resumesRunId,
    owed.originFacts?.mcpTask,
    owed.originFacts?.sourcePolicy,
    owed.originFacts?.execDelivery,
    channelRouteDedupeKey(options?.deliveryContext),
  ]);

function sharesTurn(first: Waiting, next: Waiting): boolean {
  const owners = new Set(readExecRequestOwners(first.options ?? {}));
  const nextOwners = new Set(readExecRequestOwners(next.options ?? {}));
  return (
    turnKey(first) === turnKey(next) &&
    failedTurnsOf(first.owed) === failedTurnsOf(next.owed) &&
    owners.size === nextOwners.size &&
    [...nextOwners].every((owner) => owners.has(owner))
  );
}

export function enqueueOwedTurn(
  { owed, options }: Pick<OwedWake, "owed" | "options">,
  target: SessionEventTarget,
  stored: boolean,
  abortSignal?: AbortSignal,
) {
  return withPluginRuntimeGatewayContextResolver(
    getSharedGatewayContextResolver([target]),
    () =>
      enqueueSessionEventForHost(
        owed.text,
        withExecRequestOwners(
          {
            ...options,
            agentId: owed.to.agentId,
            sessionKey: owed.to.sessionKey,
            source: owed.kind,
            sourceRunId: owed.originFacts?.sourceRunId,
            sharedRuns: owed.originFacts?.sharedRuns,
            restartTraceparent: owed.restartTraceparent,
            mcpTask: owed.originFacts?.mcpTask,
            execResultStored: stored,
            suppressErrorDelivery: FAILED_TURN_RETRY_ID.test(owed.id) || undefined,
            execDelivery: owed.originFacts?.execDelivery,
            contextKey: owed.id,
            sourceTurnId: owed.id,
            expectedTarget: target,
            abortSignal,
          },
          readExecRequestOwners(options ?? {}),
        ),
      ),
    { inheritRequestScope: false },
  );
}

async function runTurn(item: Waiting, target: SessionEventTarget): Promise<SessionEventOutcome> {
  const receipt = enqueueOwedTurn(item, target, true, item.standIn?.signal);
  item.cancelTurn = receipt.cancel;
  try {
    return await receipt.settled;
  } finally {
    item.cancelTurn = undefined;
  }
}

function withdraw(waiting: Waiting[], part: Part): boolean {
  const item = waiting.find((candidate) => candidate.parts.includes(part));
  if (!item || part.withdrawn) {
    return false;
  }
  part.withdrawn = true;
  // A shared turn still has the other results to report.
  if (!isClosed(item)) {
    return false;
  }
  if (item.taken) {
    return item.cancelTurn?.() ?? true;
  }
  void endStopped(waiting, item).catch(logStillSaved(item));
  return true;
}

const ownersOf = ({ standIn, options }: Waiting): readonly ExecRequestOwner[] =>
  standIn ? [standIn] : (readExecRequestOwners(options ?? {}) ?? []);

const logStillSaved = (item: Waiting) => (error: unknown) =>
  log.warn(`result ${item.owed.id} could not be ended yet (${formatErrorMessage(error)})`);

const groupOf = (item: Waiting) => [item, ...(item.folding?.others ?? [])];

const partsOf = (item: Waiting) => groupOf(item).flatMap(({ parts }) => parts);

const isOver = (part: Part) => part.withdrawn || part.done === true;

const isClosed = (item: Waiting) => partsOf(item).every(isOver);

const isStoppedOwner = ({ signal }: ExecRequestOwner) =>
  signal.aborted && !isAgentRunRestartAbortReason(signal.reason);

const isStopped = (item: Waiting) => isClosed(item) || ownersOf(item).some(isStoppedOwner);

const wasRead = (item: Waiting) => isClosed(item) && partsOf(item).some((part) => part.done);

const stopCause = (owners: readonly ExecRequestOwner[]) =>
  resolveStoppedResultEndCause(owners.find(isStoppedOwner)?.signal.reason) ?? "user-stop";

const endStopped = (waiting: Waiting[], item: Waiting) =>
  wasRead(item)
    ? end(waiting, item, "failed", "interrupted")
    : end(waiting, item, stopCause(ownersOf(item)));

const readerOf = ({ parts, takenByRun }: Waiting) =>
  parts.find(({ startedBy: run }) => run && listsByRun.has(run) && (run.canRead || takenByRun))
    ?.startedBy;

const heldBy = (item: Waiting) => readerOf(item) && item.takenByRun;

const sharesReader = (head: Waiting, next: Waiting) =>
  heldBy(head) === heldBy(next) && [undefined, readerOf(next)].includes(readerOf(head));

function letGo(waiting: Waiting[]) {
  const kept = new Set(
    waiting
      .map(groupOf)
      .filter((group) => group.some(readerOf))
      .flat(),
  );
  for (const item of waiting.slice()) {
    item.taken = false;
    if (isStopped(item)) {
      const ending = endStopped(waiting, item).catch(logStillSaved(item));
      void ending.finally(() => finish(waiting, item, false));
    } else if (!kept.has(item)) {
      finish(waiting, item, false);
    }
  }
}

async function end(
  waiting: Waiting[],
  item: Waiting,
  cause: SessionPendingInputEndCause,
  disposition?: "interrupted",
) {
  try {
    await withhold(item.owed, cause, disposition);
  } catch (error) {
    if (!item.taken || !isClosed(item)) {
      throw error;
    }
    await withhold(item.owed, cause, disposition);
  }
  if (cause === "user-stop") {
    log.info(`result ${item.owed.id} was withheld (${cause})`);
  } else if (!wasRead(item)) {
    log.warn(
      `result ${item.owed.id} was withheld (${cause}); process log has the output while a command is kept`,
    );
  }
  finish(waiting, item, false);
}

function remove(waiting: Waiting[], item: Waiting) {
  const index = waiting.indexOf(item);
  if (index !== -1) {
    waiting.splice(index, 1);
  }
}

function finish(waiting: Waiting[], item: Waiting, read: boolean) {
  remove(waiting, item);
  item.releaseRequest();
  for (const part of item.parts) {
    part.done = true;
    part.settled.resolve(read);
  }
}
