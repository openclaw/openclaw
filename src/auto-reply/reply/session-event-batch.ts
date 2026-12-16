/** Producer occurrences that arrive while the session's previous one runs share its next turn. */
import { isSubagentEnvelopeSession } from "../../agents/subagents/spawn/subagent-capabilities.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { readExecRequestOwners } from "../../infra/exec-request-context.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { consumeSelectedSystemEventEntries } from "../../infra/system-events.js";
import { logWarn } from "../../logger.js";
import { channelRouteDedupeKey } from "../../plugin-sdk/channel-route.js";
import {
  getSharedGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayDetachedWorkContinuation } from "../../process/gateway-work-admission.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { fold, type Owed } from "../../sessions/owed.js";
import { isCronRunSessionKey } from "../../sessions/session-key-utils.js";
import { postSessionNotice } from "../../sessions/session-notice.js";
import { createDeferredCore, type Deferred } from "../../shared/deferred.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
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
import { getSessionEventRuntimeConfig } from "./session-event-target.js";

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
 * Exits spread about a second apart often straddle a turn's start or end (measured: 2 of 6
 * real-agent trials split), so every turn of a lane waits this long for others to join.
 */
const BATCH_SETTLE_MS = 1_000;

/**
 * Each exec result carries up to a 2,000-char tail. Occurrence text must stay byte-exact,
 * so bound the shared turn by membership: results past this budget start the next turn.
 */
const BATCH_MAX_CHARS = 8_000;

/**
 * A command whose completion turn starts another command can wake its chat forever. After this
 * many turns since the last human message, results wait for the next one. A spawned worker is
 * bounded by its own run timeout instead. Accepted edge: one small entry per woken chat stays
 * in memory until the Gateway restarts.
 */
const MAX_TURNS_PER_MESSAGE = 20;

/** Turns that started execution per lane since its chat's last human interaction. */
const budgets = new Map<string, { since?: number; turns: number; noticed?: true }>();
const PAUSED = `Paused automatic follow-ups: ${MAX_TURNS_PER_MESSAGE} turns started from background command results since your last message. Send a message to continue; process log keeps each command's output.`;

/**
 * Admit one producer occurrence. It waits shortly, or until the lane's turn in flight settles
 * and shortly after, and every compatible occurrence still waiting then starts one shared turn.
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
  const held = lanes.get(key) ?? [];
  if (!lanes.has(key)) {
    lanes.set(key, held);
    const flushed = new Promise<void>((resolve) => {
      setTimeout(resolve, BATCH_SETTLE_MS);
    }).then(() => flush(key, held));
    // Hold detached work until the wake is admitted, so a one-shot command that just ended
    // keeps its databases open for it, as it did when the wake started at once.
    void runWithGatewayDetachedWorkContinuation(() => flushed, "session:event").catch(() => {});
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
    setTimeout(() => void flush(key, held), BATCH_SETTLE_MS).unref?.();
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
    first.options.execResultStored === member.options.execResultStored &&
    owners.size === new Set(memberOwners).size &&
    memberOwners.every((owner) => owners.has(owner)) &&
    channelRouteDedupeKey(first.options.deliveryContext) ===
      channelRouteDedupeKey(member.options.deliveryContext)
  );
}

async function flush(key: string, held: HeldOccurrence[]): Promise<void> {
  const first = held[0];
  if (!first) {
    lanes.delete(key);
    return;
  }
  const { agentId, sessionKey, expectedTarget } = first.options;
  // An unreadable chat keeps its wake: the budget never drops a result on a read failure.
  await readSessionEntryReadOnlyInWorker({
    agentId,
    sessionKey,
    storePath: expectedTarget.storePath,
  })
    .then((entry) => {
      const since = entry?.lastInteractionAt;
      let budget = budgets.get(key);
      if (!budget || budget.since !== since) {
        budget = { since, turns: 0 };
        budgets.set(key, budget);
      }
      if (
        budget.turns < MAX_TURNS_PER_MESSAGE ||
        isSubagentEnvelopeSession(sessionKey, { entry })
      ) {
        return startGroup(key, held);
      }
      const group = held.splice(0);
      for (const member of group) {
        member.ownership.release();
      }
      // The results stay in the chat, shown as not run; `process log` keeps their output.
      refuseSharedTurn(
        key,
        held,
        group,
        group.map((member) => member.occurrence),
        PAUSED,
      );
      const { storePath } = expectedTarget;
      if (!budget.noticed && entry?.sessionId && storePath) {
        budget.noticed = true;
        // The exit callback can still carry the finished turn's transcript writer; post outside it.
        void runInDetachedAsyncContext(() =>
          postSessionNotice({
            config: getSessionEventRuntimeConfig(),
            pluginId: "exec",
            generation: {
              agentId,
              sessionKey,
              storePath,
              sessionId: entry.sessionId,
              lifecycleRevision: entry.lifecycleRevision ?? null,
            },
            notice: {
              type: "system-notice",
              text: PAUSED,
              data: {},
            },
            idempotencyKey: `exec-wake-budget:${entry.sessionId}:${since ?? 0}`,
            deliver: {},
          }),
        ).then(
          (result) =>
            result.status === "posted" ||
            logWarn(`exec: wake pause notice ${JSON.stringify(result)}`),
          (error: unknown) => logWarn(`exec: wake pause notice failed: ${String(error)}`),
        );
      }
    })
    .catch(() => startGroup(key, held));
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
  // Fold only persisted results; the live occurrences own anything the store could not accept.
  const owed = group.flatMap(({ options }): Owed[] =>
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
  startGroup(key, held);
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
    const resolveGatewayContext = getSharedGatewayContextResolver(
      group.map((member) => member.options.expectedTarget),
    );
    receipt = withPluginRuntimeGatewayContextResolver(
      resolveGatewayContext,
      () =>
        enqueueSessionEventForHost(text, { ...first.options, expectedTarget: target, occurrences }),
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
  // Only a turn that ran counts: a refused admission and its retry from the stored row are free.
  void receipt.settled.then((outcome) => {
    const budget = budgets.get(key);
    if (outcome.executionStarted && budget) {
      budget.turns += 1;
    }
  });
  track(key, held, receipt);
}
