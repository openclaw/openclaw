import { readExecRequestOwners } from "../../infra/exec-request-context.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import {
  consumeSelectedSystemEventEntries,
  waitForSystemEventWakeCapacity,
} from "../../infra/system-events.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
import {
  bindGatewayContextResolver,
  getSharedGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { fold, type Owed } from "../../sessions/owed.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import { createDeferredCore, type Deferred } from "../../shared/deferred.js";
import { withExecResultHandoff } from "../../state/agent-database-preparation-context.js";
import {
  claimSessionEventOccurrenceInput,
  prepareSessionEventInput,
} from "./session-event-context.js";
import type {
  SessionEventOptions,
  SessionEventOutcome,
  SessionEventReceipt,
  SessionEventTarget,
} from "./session-event-contract.js";
import {
  combineSessionEventTargetsForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";

function dispatchBatch(text: string, options: SessionEventOptions) {
  const dispatch = () => enqueueSessionEventForHost(text, options);
  return options.source === "exec" && options.expectedTarget
    ? withExecResultHandoff(options.expectedTarget.sessionKey ?? options.sessionKey, dispatch)
    : dispatch();
}

type BatchMode = "shared" | "individual" | "retry";

type HeldOccurrence = ReturnType<typeof claimSessionEventOccurrenceInput> & {
  options: SessionEventOptions & {
    expectedTarget: NonNullable<SessionEventOptions["expectedTarget"]>;
  };
  queueKey: string;
  retired: boolean;
  mode: BatchMode;
  releaseAuthority?: () => void;
  settled: Deferred<SessionEventOutcome>;
  accepted: Deferred<Awaited<SessionEventReceipt["accepted"]>>;
  batch?: SharedBatch;
};

type SharedBatch = {
  size: number;
  cancelled: Set<HeldOccurrence>;
  cancel?: () => boolean;
  folded?: { head: HeldOccurrence; target: SessionEventTarget; settled: Deferred<boolean> };
};

type StoredRetry = (
  target: SessionEventTarget,
  bind: (cancel: () => boolean) => void,
) => Promise<boolean>;

type BatchReceipt = SessionEventReceipt & {
  retryFolded?: (retry: StoredRetry) => Promise<boolean> | undefined;
};

const lanes = new Map<string, HeldOccurrence[]>();

const BATCH_SETTLE_MS = 1_000;
const BATCH_ADMISSION_WAIT_MS = 10_000;

const BATCH_MAX_CHARS = 8_000;

function laneKey(agentId: string, sessionKey: string) {
  return JSON.stringify([agentId, sessionKey]);
}

export function takeSessionEventBatchRetry(agentId: string, sessionKey: string) {
  if (!lanes.has(laneKey(agentId, sessionKey))) {
    return undefined;
  }
  return waitForSystemEventWakeCapacity(
    resolveSystemEventQueueKey(sessionKey, agentId),
    BATCH_ADMISSION_WAIT_MS,
  );
}

export function enqueueBatchedSessionEventForHost(
  text: string,
  options: SessionEventOptions,
  mode: BatchMode = "shared",
): BatchReceipt {
  const target = options.expectedTarget;
  if (!target || options.occurrences || isCronRunSessionKey(options.sessionKey)) {
    return dispatchBatch(text, options);
  }
  const key = laneKey(options.agentId, options.sessionKey);
  options.assertCurrent?.();
  target.assertCurrent?.();
  const { agentId, sessionKey, operatorAuthority } = prepareSessionEventInput(text, options);
  const ref: { member?: HeldOccurrence } = {};
  const claim = claimSessionEventOccurrenceInput({
    text,
    options,
    sessionKey,
    agentId,
    route: structuredClone(options.deliveryContext ?? target.deliveryContext),
    execRequestOwners: readExecRequestOwners(options),
    cancel: () => {
      const held = ref.member;
      if (held?.batch) {
        cancelBatchMember(key, held, held.batch);
      } else if (held) {
        retire(key, held);
      }
    },
  });
  const member: HeldOccurrence = {
    ...claim,
    options: { ...options, expectedTarget: target },
    queueKey: resolveSystemEventQueueKey(sessionKey, agentId),
    retired: false,
    mode,
    settled: createDeferredCore(),
    accepted: createDeferredCore(),
  };
  try {
    member.releaseAuthority = operatorAuthority?.retain?.();
  } catch (error) {
    claim.ownership.cancel();
    throw error;
  }
  ref.member = member;
  const held = lanes.get(key) ?? [];
  held.push(member);
  if (!lanes.has(key)) {
    lanes.set(key, held);
    const flushed = new Promise<void>((resolve) => {
      setTimeout(resolve, BATCH_SETTLE_MS);
    }).then(() => startGroup(key, held));
    void runWithGatewayDetachedWorkContinuation(() => flushed, "session:event").catch(() => {});
  }
  return {
    id: claim.occurrenceId,
    cancel: () =>
      member.batch
        ? cancelBatchMember(key, member, member.batch)
        : !member.retired && claim.ownership.cancel(),
    retryFolded: (retry) => {
      const batch = member.batch;
      const folded = batch?.folded;
      if (!batch || !folded) {
        return undefined;
      }
      // Only the first row survives. Keep every removal callback alive through its retry.
      if (folded.head === member) {
        folded.settled.resolve(retry(folded.target, (cancel) => bindCancellation(batch, cancel)));
      }
      return folded.settled.promise;
    },
    settled: member.settled.promise,
    accepted: member.accepted.promise,
  };
}

function cancelBatchMember(key: string, member: HeldOccurrence, batch: SharedBatch) {
  if ((member.retired && !batch.folded) || batch.cancelled.has(member)) {
    return false;
  }
  batch.cancelled.add(member);
  if (batch.cancelled.size < batch.size) {
    return false;
  }
  if (batch.cancel) {
    return batch.cancel();
  }
  if (batch.folded) {
    return false;
  }
  for (const pending of batch.cancelled) {
    pending.ownership.cancel();
    retire(key, pending);
  }
  return true;
}

function bindCancellation(batch: SharedBatch, cancel: () => boolean) {
  batch.cancel = cancel;
  if (batch.cancelled.size === batch.size) {
    cancel();
  }
}

function retire(key: string, member: HeldOccurrence) {
  if (member.retired || member.batch?.cancel) {
    return;
  }
  member.retired = true;
  const held = lanes.get(key) ?? [];
  if (held.includes(member)) {
    held.splice(held.indexOf(member), 1);
  }
  member.releaseAuthority?.();
  member.accepted.resolve({ ok: false, error: "Session event was cancelled before acceptance" });
  member.settled.resolve({ status: "cancelled", executionStarted: false, delivered: false });
}

function track(key: string, held: HeldOccurrence[], receipt: SessionEventReceipt) {
  lanes.set(key, held);
  const next = () => {
    if (held.length === 0) {
      lanes.delete(key);
      return;
    }
    setTimeout(() => startGroup(key, held), BATCH_SETTLE_MS).unref?.();
  };
  void receipt.settled.then(next, next);
}

function sameBatch(first: HeldOccurrence, member: HeldOccurrence): boolean {
  // Only the first stored row can retry after a fold.
  if (first.mode === "individual" || first.mode !== member.mode) {
    return false;
  }
  const owners = new Set(readExecRequestOwners(first.options));
  const memberOwners = readExecRequestOwners(member.options) ?? [];
  return (
    first.options.sourceRunId === member.options.sourceRunId &&
    first.options.execWaiterRunId === member.options.execWaiterRunId &&
    first.options.execResultStored === member.options.execResultStored &&
    owners.size === new Set(memberOwners).size &&
    memberOwners.every((owner) => owners.has(owner)) &&
    channelRouteDedupeKey(first.options.deliveryContext) ===
      channelRouteDedupeKey(member.options.deliveryContext)
  );
}

function startGroup(key: string, held: HeldOccurrence[]) {
  const first = held[0];
  if (!first) {
    lanes.delete(key);
    return;
  }
  const group = [first];
  let target = first.options.expectedTarget;
  let chars = first.occurrence.text.length;
  for (const member of held.slice(1)) {
    chars += 1 + member.occurrence.text.length;
    if (chars > BATCH_MAX_CHARS || !sameBatch(first, member)) {
      break;
    }
    try {
      target = combineSessionEventTargetsForHost(
        [...group, member].map((item) => item.options.expectedTarget),
      );
    } catch {
      break;
    }
    group.push(member);
  }
  held.splice(0, group.length);
  const occurrences = group.map((member) => member.occurrence);
  const text = occurrences.map((event) => event.text).join("\n");
  const storedResults = group.flatMap(({ options }): Owed[] =>
    options.execResultStored && options.sourceTurnId && options.expectedTarget.storePath
      ? [
          {
            id: options.sourceTurnId,
            to: chatRef({ ...options, storePath: options.expectedTarget.storePath }),
            kind: "exec",
            text,
          },
        ]
      : [],
  );
  const [head, ...others] = storedResults;
  if (head && others.length > 0) {
    // The write can absorb every sibling into the first row before its promise settles.
    const batch = { size: group.length, cancelled: new Set<HeldOccurrence>() };
    for (const member of group) {
      member.batch = batch;
    }
    void fold(head, others).then(
      () => startSharedTurn(key, held, group, target, occurrences, text),
      (error: unknown) => {
        for (const member of group) {
          if (batch.cancelled.has(member)) {
            member.ownership.cancel();
            retire(key, member);
          } else {
            member.ownership.release();
          }
        }
        refuseSharedTurn(key, held, group, occurrences, error);
      },
    );
    return;
  }
  startSharedTurn(key, held, group, target, occurrences, text);
}

function refuseSharedTurn(
  key: string,
  held: HeldOccurrence[],
  group: HeldOccurrence[],
  occurrences: HeldOccurrence["occurrence"][],
  error: unknown,
) {
  consumeSelectedSystemEventEntries(group[0]!.queueKey, occurrences);
  for (const member of group) {
    if (member.retired) {
      continue;
    }
    member.retired = true;
    member.releaseAuthority?.();
    member.accepted.resolve({ ok: false, error: String(error) });
    member.settled.resolve({
      status: "failed",
      executionStarted: false,
      delivered: false,
      error: String(error),
    });
  }
  startGroup(key, held);
}

function startSharedTurn(
  key: string,
  held: HeldOccurrence[],
  group: HeldOccurrence[],
  target: HeldOccurrence["options"]["expectedTarget"],
  queued: HeldOccurrence["occurrence"][],
  text: string,
) {
  const first = group[0]!;
  let combined: HeldOccurrence["occurrence"] | undefined;
  for (const member of group) {
    if (first.batch) {
      combined ??= member.ownership.rekeyForBatch(text);
    }
    member.ownership.release();
  }
  if (group.every((member) => member.retired)) {
    startGroup(key, held);
    return;
  }
  if (first.batch) {
    first.batch.folded = { head: first, target, settled: createDeferredCore() };
    if (combined) {
      // A stale removal for one command must not abort the combined turn.
      consumeSelectedSystemEventEntries(first.queueKey, queued);
    }
  }
  const occurrences = combined ? [combined] : queued;
  let receipt: SessionEventReceipt;
  try {
    const resolveGatewayContext = getSharedGatewayContextResolver(
      group.map((member) => member.options.expectedTarget),
    );
    if (first.batch) {
      bindGatewayContextResolver(target, resolveGatewayContext);
    }
    receipt = withPluginRuntimeGatewayContextResolver(
      resolveGatewayContext,
      () => dispatchBatch(text, { ...first.options, expectedTarget: target, occurrences }),
      { inheritRequestScope: false },
    );
  } catch (error) {
    refuseSharedTurn(key, held, group, occurrences, error);
    return;
  }
  const batch: SharedBatch = first.batch ?? {
    size: group.length,
    cancelled: new Set<HeldOccurrence>(),
  };
  bindCancellation(batch, receipt.cancel);
  for (const member of group) {
    member.batch = batch;
    member.releaseAuthority?.();
    member.accepted.resolve(receipt.accepted);
    member.settled.resolve(receipt.settled);
  }
  track(key, held, receipt);
}
