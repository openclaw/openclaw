import { readExecRequestOwners } from "../../infra/exec-request-context.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import {
  consumeSelectedSystemEventEntries,
  waitForSystemEventWakeCapacity,
} from "../../infra/system-events.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
import {
  getSharedGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { fold, type Owed } from "../../sessions/owed.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import { createDeferredCore, type Deferred } from "../../shared/deferred.js";
import {
  claimSessionEventOccurrenceInput,
  prepareSessionEventInput,
} from "./session-event-context.js";
import type {
  SessionEventOptions,
  SessionEventOutcome,
  SessionEventReceipt,
} from "./session-event-contract.js";
import {
  combineSessionEventTargetsForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";

type HeldOccurrence = ReturnType<typeof claimSessionEventOccurrenceInput> & {
  options: SessionEventOptions & {
    expectedTarget: NonNullable<SessionEventOptions["expectedTarget"]>;
  };
  queueKey: string;
  retired: boolean;
  individual: boolean;
  handoff?: Promise<void>;
  releaseAuthority?: () => void;
  settled: Deferred<SessionEventOutcome>;
  accepted: Deferred<Awaited<SessionEventReceipt["accepted"]>>;
  batch?: { receipt: SessionEventReceipt; size: number; cancelled: Set<HeldOccurrence> };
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
  mode: "shared" | "individual" = "shared",
  handoff?: Promise<void>,
): SessionEventReceipt {
  const target = options.expectedTarget;
  if (!target || options.occurrences || isCronRunSessionKey(options.sessionKey)) {
    return enqueueSessionEventForHost(text, options);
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
    cancel: () => ref.member && retire(key, ref.member),
  });
  const member: HeldOccurrence = {
    ...claim,
    options: { ...options, expectedTarget: target },
    queueKey: resolveSystemEventQueueKey(sessionKey, agentId),
    retired: false,
    individual: mode === "individual",
    handoff,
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
    cancel: () => {
      const batch = member.batch;
      if (!batch) {
        return !member.retired && claim.ownership.cancel();
      }
      batch.cancelled.add(member);
      return batch.cancelled.size === batch.size && batch.receipt.cancel();
    },
    settled: member.settled.promise,
    accepted: member.accepted.promise,
  };
}

function retire(key: string, member: HeldOccurrence) {
  if (member.retired || member.batch) {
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
  if (first.individual || member.individual) {
    return false;
  }
  const owners = new Set(readExecRequestOwners(first.options));
  const memberOwners = readExecRequestOwners(member.options) ?? [];
  return (
    first.options.sourceRunId === member.options.sourceRunId &&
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
  const pending = group.filter((member) => member.handoff !== undefined);
  if (pending.length) {
    void Promise.allSettled(
      pending.map((member) => Promise.race([member.handoff, member.settled.promise])),
    ).then(() => {
      for (const member of pending) {
        member.handoff = undefined;
      }
      startGroup(key, held);
    });
    return;
  }
  held.splice(0, group.length);
  const occurrences = group.map((member) => member.occurrence);
  const text = occurrences.map((event) => event.text).join("\n");
  const entries = group.flatMap(
    ({ options, occurrence }) =>
      options.execResults ??
      (options.sourceTurnId
        ? [{ id: options.sourceTurnId, length: occurrence.text.length, unsteered: true as const }]
        : []),
  );
  const execResults = entries.length > 1 ? entries : group[0]?.options.execResults;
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
    void fold({ ...head, execResults }, others).then(
      () => startSharedTurn(key, held, group, target, occurrences, text, execResults),
      (error: unknown) => {
        for (const member of group) {
          member.ownership.release();
        }
        refuseSharedTurn(key, held, group, occurrences, error);
      },
    );
    return;
  }
  startSharedTurn(key, held, group, target, occurrences, text, execResults);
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
  occurrences: HeldOccurrence["occurrence"][],
  text: string,
  execResults: Owed["execResults"],
) {
  const first = group[0]!;
  for (const member of group) {
    member.ownership.release();
  }
  let receipt: SessionEventReceipt;
  try {
    const resolveGatewayContext = getSharedGatewayContextResolver(
      group.map((member) => member.options.expectedTarget),
    );
    receipt = withPluginRuntimeGatewayContextResolver(
      resolveGatewayContext,
      () =>
        enqueueSessionEventForHost(text, {
          ...first.options,
          execResults,
          expectedTarget: target,
          occurrences,
        }),
      { inheritRequestScope: false },
    );
  } catch (error) {
    refuseSharedTurn(key, held, group, occurrences, error);
    return;
  }
  const batch = { receipt, size: group.length, cancelled: new Set<HeldOccurrence>() };
  for (const member of group) {
    member.batch = batch;
    member.releaseAuthority?.();
    member.accepted.resolve(receipt.accepted);
    member.settled.resolve(receipt.settled);
  }
  track(key, held, receipt);
}
