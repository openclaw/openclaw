/** Producer occurrences that arrive while the session's previous one runs share its next turn. */
import { readExecRequestOwners } from "../../infra/exec-request-context.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { consumeSelectedSystemEventEntries } from "../../infra/system-events.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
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
  releaseAuthority?: () => void;
  settled: Deferred<SessionEventOutcome>;
  accepted: Deferred<Awaited<SessionEventReceipt["accepted"]>>;
  batch?: { receipt: SessionEventReceipt; size: number; cancelled: Set<HeldOccurrence> };
};

/** One in-flight turn per session; occurrences arriving meanwhile wait for its settlement. */
const lanes = new Map<string, HeldOccurrence[]>();

/**
 * Waiting occurrences already sat behind a whole turn. Exits spread about a second apart
 * often straddle its end (measured: 2 of 6 real-agent trials split), so give stragglers
 * this long to join. A first or lone occurrence never waits.
 */
const BATCH_SETTLE_MS = 1_000;

/**
 * Each exec result carries up to a 2,000-char tail. Occurrence text must stay byte-exact,
 * so bound the shared turn by membership: results past this budget start the next turn.
 */
const BATCH_MAX_CHARS = 8_000;

/**
 * Admit one producer occurrence. With no turn of this lane in flight it starts at once,
 * like enqueueSessionEventForHost. Otherwise it waits, and every compatible occurrence still
 * waiting shortly after that turn settles starts one shared turn.
 *
 * Accepted edges: waiting occurrences start after the in-flight turn settles, so a human
 * message queued in followup or collect mode meanwhile may run first; once a shared turn is
 * queued, one member's removal no longer edits its prompt.
 */
export function enqueueBatchedSessionEventForHost(
  text: string,
  options: SessionEventOptions,
): SessionEventReceipt {
  const target = options.expectedTarget;
  // A cron run ends with its executor; a completion held here past that end would be refused.
  if (!target || options.occurrences || isCronRunSessionKey(options.sessionKey)) {
    return enqueueSessionEventForHost(text, options);
  }
  const key = JSON.stringify([options.agentId, options.sessionKey]);
  const held = lanes.get(key);
  if (!held) {
    const receipt = enqueueSessionEventForHost(text, options);
    track(key, [], receipt);
    return receipt;
  }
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
    // Queue retirement (restart, store replacement, Stop) settles a waiting occurrence.
    cancel: () => ref.member && retire(key, ref.member),
  });
  const member: HeldOccurrence = {
    ...claim,
    options: { ...options, expectedTarget: target },
    queueKey: resolveSystemEventQueueKey(sessionKey, agentId),
    retired: false,
    settled: createDeferredCore(),
    accepted: createDeferredCore(),
  };
  try {
    // The completed process may release its source; this occurrence keeps it until admission.
    member.releaseAuthority = operatorAuthority?.retain?.();
  } catch (error) {
    claim.ownership.cancel();
    throw error;
  }
  ref.member = member;
  held.push(member);
  return {
    id: claim.occurrenceId,
    cancel: () => {
      const batch = member.batch;
      if (!batch) {
        return !member.retired && claim.ownership.cancel();
      }
      // A shared turn carries other results; retire it only when every member is removed.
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
    setTimeout(() => flush(key, held), BATCH_SETTLE_MS).unref?.();
  };
  void receipt.settled.then(next, next);
}

function sameBatch(first: HeldOccurrence, member: HeldOccurrence): boolean {
  const owners = new Set(readExecRequestOwners(first.options));
  const memberOwners = readExecRequestOwners(member.options) ?? [];
  // Stop retires every owner's shared turn, so only one request's occurrences share it.
  // The shared turn names one launch run, so it carries only that run's commands.
  return (
    first.options.sourceRunId === member.options.sourceRunId &&
    first.options.deliver === member.options.deliver &&
    first.options.onPrivateExecReply === member.options.onPrivateExecReply &&
    owners.size === new Set(memberOwners).size &&
    memberOwners.every((owner) => owners.has(owner)) &&
    channelRouteDedupeKey(first.options.deliveryContext) ===
      channelRouteDedupeKey(member.options.deliveryContext)
  );
}

function flush(key: string, held: HeldOccurrence[]) {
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
  // Each exec result is an owed row keyed by its turn id; the shared turn answers all of them.
  const owed = group.flatMap(({ options }): Owed[] =>
    options.source === "exec" && options.sourceTurnId && options.expectedTarget.storePath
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
  const [head, ...others] = owed;
  if (head && others.length > 0) {
    // The fold makes the first row carry every result in one write. If it fails, no member is
    // double-carried: the shared turn is refused and each member retries its own stored row.
    void fold(head, others).then(
      () => startSharedTurn(key, held, group, target, occurrences, text),
      (error: unknown) => {
        for (const member of group) {
          member.ownership.release();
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
  // A rejected occurrence carries no producer contract; consume it.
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
  flush(key, held);
}

function startSharedTurn(
  key: string,
  held: HeldOccurrence[],
  group: HeldOccurrence[],
  target: HeldOccurrence["options"]["expectedTarget"],
  occurrences: HeldOccurrence["occurrence"][],
  text: string,
) {
  const first = group[0]!;
  for (const member of group) {
    // Return custody to the queue so the shared turn claims the exact occurrences.
    member.ownership.release();
  }
  let receipt: SessionEventReceipt;
  try {
    receipt = enqueueSessionEventForHost(text, {
      ...first.options,
      expectedTarget: target,
      occurrences,
    });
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
