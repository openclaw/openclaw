import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isRequiredReplyExpectation } from "../../../agents/reply-completion.js";
import { normalizeChatType } from "../../../channels/chat-type.js";
import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import { withSystemEventOwner } from "../../../infra/system-event-ownership.js";
import { enqueueSystemEvent, peekSystemEventEntries } from "../../../infra/system-events.js";
import {
  diagnosticLogger,
  logMessageQueuedWithBacklogPolicy,
} from "../../../logging/diagnostic-runtime.js";
import { channelRouteDedupeKey } from "../../../plugin-sdk/channel-route.js";
import { defaultRuntime } from "../../../runtime.js";
import type { SessionControllerSourceInjection } from "../../../sessions/session-controller.contracts.js";
import { settleSessionControllerSourceInjectionOrder } from "../../../sessions/session-controller.mailbox-source.js";
import {
  beginSessionControllerSourceInjection,
  submitSessionControllerInput,
  retireSessionControllerInput,
  findSessionControllerSourceMailbox,
} from "../../../sessions/session-controller.mailbox.js";
import { applyQueueDropPolicy, countPendingQueueItems } from "../../../utils/queue-helpers.js";
import {
  carryPendingGroupHistory,
  retainQueuedHistory,
  preserveAmbientOverflowContext,
  preview,
} from "./ambient-context.js";
import { resolveFollowupAuthorizationKey } from "./delivery-context.js";
import { dropAbortedFollowups, rememberFollowupDrainCallback } from "./drain.js";
import {
  admitFollowupRunLifecycle,
  completeFollowupRunLifecycle,
  markFollowupRunEnqueued,
} from "./lifecycle.js";
import { followupSourceRunners, getExistingFollowupQueue, getFollowupQueue } from "./state.js";
import {
  isFollowupRunAborted,
  resolveFollowupAbortSignal,
  type EnqueueFollowupRunOptions,
  type FollowupRun,
  type InternalFollowupRun,
  type QueueDedupeMode,
  type QueueSettings,
} from "./types.js";

const RECENT_MESSAGE_ID_TTL = 5 * 60 * 1000;
const MAX_RECENT_MESSAGE_IDS = 10_000;
const QUEUE_DROP_OLD_CONTEXT_KEY = "queue:drop-old";

function followupMessageRouteIdentityKey(run: FollowupRun): string {
  return JSON.stringify([
    channelRouteDedupeKey({
      channel: run.originatingChannel,
      to: run.originatingTo,
      accountId: run.originatingAccountId,
      threadId: run.originatingThreadId,
    }),
    normalizeChatType(run.originatingChatType) ?? "",
  ]);
}

function isRunAlreadyQueued(run: FollowupRun, items: FollowupRun[]): boolean {
  const messageId = normalizeOptionalString(run.messageId);
  if (messageId) {
    const messageRouteKey = followupMessageRouteIdentityKey(run);
    return items.some(
      (item) =>
        normalizeOptionalString(item.messageId) === messageId &&
        followupMessageRouteIdentityKey(item) === messageRouteKey,
    );
  }
  return false;
}

export function enqueueFollowupRun(
  key: string,
  run: FollowupRun,
  requestedSettings: QueueSettings,
  dedupeMode: QueueDedupeMode = "message-id",
  runFollowup?: (run: FollowupRun) => Promise<void>,
  restartIfIdle = true,
  options: EnqueueFollowupRunOptions = {},
): boolean {
  if (isFollowupRunAborted(run)) {
    return false;
  }
  const settings = run.operatorAuthority?.participationCeiling
    ? { ...requestedSettings, mode: "followup" as const }
    : requestedSettings;
  if (run.operatorAuthority?.participationCeiling) {
    run.disableCollectBatching = true;
    run.protectFromQueueOverflow = true;
  }
  if (options.position === "front") {
    run.protectFromQueueOverflow = true;
  }
  // Peek before getFollowupQueue: rejecting a redelivery after the original
  // queue drained and self-deleted must not recreate an empty registry entry,
  // which nothing would ever delete again.
  const messageId = dedupeMode !== "none" ? normalizeOptionalString(run.messageId) : undefined;
  // Use JSON tuple serialization to avoid delimiter-collision edge cases when
  // channel/to/account values contain "|" characters.
  const recentMessageIdKey = messageId
    ? JSON.stringify(["queue", key, followupMessageRouteIdentityKey(run), messageId])
    : undefined;
  if (recentMessageIdKey) {
    const mailbox = findSessionControllerSourceMailbox(key, run, options.storePath);
    const now = Date.now();
    const record = mailbox?.recentSources.get(recentMessageIdKey);
    if (record) {
      if (record.expires > now) {
        return false;
      }
      mailbox?.recentSources.delete(recentMessageIdKey);
    }
  }
  const input = submitSessionControllerInput(key, run, settings, { storePath: options.storePath });
  if (
    input.phase === "consumed" ||
    input.claim ||
    input.withdrawalHolds ||
    input.retirementRequested ||
    input.abortSignal.aborted
  ) {
    return false;
  }
  try {
    const queue = getFollowupQueue(key, settings, input.mailbox.owner.target);
    if (dedupeMode !== "none" && isRunAlreadyQueued(run, queue.items)) {
      // A redelivery may reuse the accepted source; reject only its duplicate enqueue.
      if (!queue.items.some((item) => item.controllerInput === input)) {
        retireSessionControllerInput(input);
      }
      return false;
    }
    // Automatic successors (Goal, plan follow-up) must not consume the last slot needed by real
    // input, and never displace each other. Capture candidates now, but retire them only after
    // the incoming source is admitted.
    const isAutomatic = (item: FollowupRun) => Boolean(item.goalContinuation || item.planFollowup);
    const supersededGoals = isAutomatic(run)
      ? []
      : queue.items.filter((item) => isAutomatic(item) && !queue.inFlight.has(item));
    // Preserve later prompts while an older steer decides between same-turn
    // delivery and fallback; overflow resumes when the gate resolves.
    const deferOverflow = options.steerCandidate || queue.entries.some((item) => item.injection);
    // drop:new rejects this source without mutating the existing queue. Do not
    // publish an external queued identity for work that will never be admitted.
    if (
      !deferOverflow &&
      queue.dropPolicy === "new" &&
      queue.cap > 0 &&
      countPendingQueueItems(queue.items, queue.inFlight) - supersededGoals.length >= queue.cap &&
      (isDiscardableRoomEvent(run) ||
        !queue.items.some((item) => !queue.inFlight.has(item) && isDiscardableRoomEvent(item)))
    ) {
      if (isDiscardableRoomEvent(run)) {
        discardOverflowRoomEvent(run, "queue-cap-new", queue);
      } else {
        settleFollowupQueueRefusal(queue, run);
      }
      return false;
    }
    // Deferred publication wakes Gateway waiters, which must already see the queued phase.
    // Payload readiness and selector wake remain below, after admission and overflow policy.
    input.phase = "waiting";
    if (!markFollowupRunEnqueued(run)) {
      retireSessionControllerInput(input);
      return false;
    }
    const superseded = supersededGoals.filter(
      (goal) => goal.controllerInput?.payload === "ready" && !queue.inFlight.has(goal),
    );
    for (const goal of superseded) {
      goal.controllerInput!.payload = "unbound";
    }
    for (const goal of superseded) {
      completeFollowupRunLifecycle(goal);
    }
    if (!deferOverflow && !applyFollowupQueueOverflow(queue, run)) {
      return false;
    }
    const front =
      options.position === "front" && (!deferOverflow || options.steerCandidate === true);
    queue.lastEnqueuedAt = performance.now();
    queue.lastRun = run.run;
    run.queueAbortSignal = queue.abortController.signal;
    const queuedInput = run.controllerInput!;
    queuedInput.payload = "ready";
    if (front) {
      queue.priority = queuedInput;
    }
    if (recentMessageIdKey) {
      const now = Date.now();
      const recentInput = run.controllerInput;
      if (!recentInput) {
        throw new Error("Dedupe source was not submitted to its mailbox");
      }
      const mailbox = recentInput.mailbox;
      const inputInstance = recentInput.instance;
      for (const [alias, record] of mailbox.recentSources) {
        if (record.expires <= now) {
          mailbox.recentSources.delete(alias);
        }
      }
      if (mailbox.recentSources.size >= MAX_RECENT_MESSAGE_IDS) {
        mailbox.recentSources.delete(mailbox.recentSources.keys().next().value!);
      }
      mailbox.recentSources.set(recentMessageIdKey, {
        inputInstance,
        expires: now + RECENT_MESSAGE_ID_TTL,
      });
      const lifecycle = run.turnAdoptionLifecycle;
      if (lifecycle) {
        const onAbandoned = lifecycle.onAbandoned;
        lifecycle.onAbandoned = () => {
          if (mailbox.recentSources.get(recentMessageIdKey)?.inputInstance === inputInstance) {
            mailbox.recentSources.delete(recentMessageIdKey);
          }
          return onAbandoned?.();
        };
        const onDropped = lifecycle.onDropped;
        if (onDropped) {
          lifecycle.onDropped = (reason) => {
            if (mailbox.recentSources.get(recentMessageIdKey)?.inputInstance === inputInstance) {
              mailbox.recentSources.delete(recentMessageIdKey);
            }
            return onDropped(reason);
          };
        }
      }
    }
    if (runFollowup) {
      if (!followupSourceRunners.has(queuedInput)) {
        followupSourceRunners.set(queuedInput, runFollowup);
      }
      rememberFollowupDrainCallback(key, runFollowup, queue);
    }
    const signal = resolveFollowupAbortSignal({
      abortSignal: run.abortSignal,
      operatorAuthority: run.operatorAuthority,
    });
    if (signal && runFollowup) {
      const onAbort = () => {
        // Cancellation must release pending ownership even while normal draining is dormant.
        void dropAbortedFollowups(queue, runFollowup).catch((error: unknown) => {
          defaultRuntime.error?.(`followup queue cancellation failed: ${String(error)}`);
        });
      };
      const disposeSource = queuedInput.custody.disposeSource;
      queuedInput.custody.disposeSource = () => {
        signal.removeEventListener("abort", onAbort);
        disposeSource?.();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
    }
    if (restartIfIdle) {
      queue.dispatchEnabled = true;
      queue.wake();
    }
    if (!options.steerCandidate) {
      retainQueuedHistory(run);
      settleSessionControllerSourceInjectionOrder(input, false);
    }
    return true;
  } catch (error) {
    // A reserved but invisible head must not block later input after validation fails.
    retireSessionControllerInput(input);
    throw error;
  }
}

function settleFollowupQueueRefusal(
  queue: ReturnType<typeof getFollowupQueue>,
  run: FollowupRun,
): void {
  let protectedPendingCount = 0;
  for (const item of queue.items) {
    if (!queue.inFlight.has(item) && item.protectFromQueueOverflow === true) {
      protectedPendingCount += 1;
    }
  }
  // Protected work can fill the cap even after every evictable source is removed.
  // That is retryable backpressure under every policy, including drop:new.
  const reason =
    queue.dropPolicy === "new" && protectedPendingCount < queue.cap ? "queue-cap-new" : "queue-cap";
  if (reason === "queue-cap-new") {
    run.userTurnTranscriptRecorder?.finishPendingInput?.("cancelled", "overflow");
  }
  run.onQueueDisposition?.(reason);
  completeFollowupRunLifecycle(
    run,
    reason === "queue-cap-new" ? { kind: "dropped", reason } : undefined,
  );
}

function isDiscardableRoomEvent(run: FollowupRun): boolean {
  return (
    run.currentInboundEventKind === "room_event" &&
    !isRequiredReplyExpectation(run.run.terminalReplyExpectation) &&
    run.protectFromQueueOverflow !== true
  );
}

function discardOverflowRoomEvent(
  run: FollowupRun,
  disposition: "queue-cap-old" | "queue-cap-new",
  queue: ReturnType<typeof getFollowupQueue>,
  candidates: FollowupRun[] = [],
): void {
  const contextPreserved =
    queue.dropPolicy === "summarize" && preserveAmbientOverflowContext(run, candidates, queue.cap);
  if (run.controllerInput) {
    run.controllerInput.payload = "unbound";
  }
  run.userTurnTranscriptRecorder?.finishPendingInput?.("cancelled", "overflow");
  run.onQueueDisposition?.(disposition);
  diagnosticLogger.info("followup queue discarded ambient room event at capacity", {
    sessionId: run.run.sessionId,
    disposition,
    contextPreserved,
  });
  // This is a terminal policy decision, not abandonment: reopening durable ingress
  // would replay the chatter we just shed. Adoption only settles source custody;
  // no model or tool execution is admitted here.
  void admitFollowupRunLifecycle(run).then(
    () => {
      completeFollowupRunLifecycle(run, "consumed");
    },
    (error: unknown) => {
      completeFollowupRunLifecycle(run);
      defaultRuntime.error?.(`followup ambient overflow settlement failed: ${String(error)}`);
    },
  );
}

function applyFollowupQueueOverflow(
  queue: ReturnType<typeof getFollowupQueue>,
  run: FollowupRun,
): boolean {
  const pendingCount = countPendingQueueItems(queue.items, queue.inFlight);
  if (queue.cap > 0 && pendingCount >= queue.cap) {
    const needed = pendingCount - queue.cap + 1;
    const ambient = queue.items
      .filter((item) => !queue.inFlight.has(item) && isDiscardableRoomEvent(item))
      .slice(0, needed);
    // Ambient input must never displace requests or protected work. Same-class
    // drop:new keeps its existing meaning; otherwise retain the newest context.
    if (isDiscardableRoomEvent(run) && (queue.dropPolicy === "new" || ambient.length < needed)) {
      discardOverflowRoomEvent(
        run,
        "queue-cap-new",
        queue,
        queue.items.filter((item) => !queue.inFlight.has(item)),
      );
      return false;
    }
    const survivors = queue.items.filter(
      (item) => !queue.inFlight.has(item) && !ambient.includes(item),
    );
    for (const item of ambient) {
      discardOverflowRoomEvent(item, "queue-cap-old", queue, [...survivors, run]);
    }
  }
  const survivors: InternalFollowupRun[] = queue.items;
  const shouldEnqueue = applyQueueDropPolicy<InternalFollowupRun>({
    // The policy splices its own snapshot; mailbox membership changes through payload.
    queue: { items: survivors, cap: queue.cap, dropPolicy: queue.dropPolicy },
    inFlight: queue.inFlight,
    onDrop: (dropped) => {
      if (queue.dropPolicy === "summarize") {
        // Overflow only regroups these sources into one combined turn with full text.
        for (const source of dropped) {
          if (source.controllerInput) {
            source.controllerInput.payload = "summary";
          }
        }
        queue.summarySources.push(...dropped);
        queue.droppedCount += dropped.length;
        return;
      }
      // Prepending newest victim first preserves order when a cap reduction drops several.
      const carrySettlements = new Map<InternalFollowupRun, Promise<unknown>>();
      for (let i = dropped.length - 1; i >= 0; i--) {
        const item = dropped[i]!;
        if (item.pendingGroupHistory) {
          const settlement = carryPendingGroupHistory(item, [
            ...survivors.filter((s) => !queue.inFlight.has(s)),
            run,
          ]);
          if (settlement) {
            carrySettlements.set(item, settlement);
          }
        }
      }
      for (const item of dropped) {
        // Remove pending visibility immediately, while the input retains its
        // asynchronous source-cleanup custody until the actual receipt settles.
        if (item.controllerInput) {
          item.controllerInput.payload = "unbound";
        }
        item.userTurnTranscriptRecorder?.finishPendingInput?.("cancelled", "overflow");
        item.onQueueDisposition?.("queue-cap-old");
        const settleDropped = () =>
          completeFollowupRunLifecycle(item, { kind: "dropped", reason: "queue-cap-old" });
        const settlement = carrySettlements.get(item);
        if (settlement) {
          void settlement.then(settleDropped, (error: unknown) => {
            diagnosticLogger.warn(
              `followup queue carried-history checkpoint failed: ${String(error)}`,
            );
            settleDropped();
          });
        } else {
          settleDropped();
        }
      }
      // The operator chose to discard the text; tell the agent only that it happened.
      // Evictions before the next turn coalesce into one notice with a running count.
      const latest = dropped.at(-1);
      if (latest?.run.sessionKey) {
        const eventOptions = withSystemEventOwner(
          {
            sessionKey: latest.run.sessionKey,
            contextKey: QUEUE_DROP_OLD_CONTEXT_KEY,
            replace: true,
          },
          latest.run.agentId,
        );
        const pending = peekSystemEventEntries(eventOptions.sessionKey).find(
          (event) => event.contextKey === QUEUE_DROP_OLD_CONTEXT_KEY,
        );
        const count = dropped.length + Number(pending?.text.match(/^Dropped (\d+) /)?.[1] ?? 0);
        const sender = preview(latest.run.senderName || latest.run.senderId || "unknown", 80);
        enqueueSystemEvent(
          `Dropped ${count} queued ${count === 1 ? "message" : "messages"} because the session queue was full (drop: old). Latest sender: ${JSON.stringify(sender)}.`,
          eventOptions,
        );
      }
    },
    isProtected: (item) => item.protectFromQueueOverflow === true,
  });
  if (!shouldEnqueue) {
    settleFollowupQueueRefusal(queue, run);
  }
  return shouldEnqueue;
}

export function getFollowupQueueDepth(key: string): number {
  const queue = getExistingFollowupQueue(key);
  return queue ? countPendingQueueItems(queue.items, queue.inFlight) : 0;
}

/** Claims the next pending user request from the same route and principal. */
export function claimNextQueuedFollowupRequestFrom(
  key: string,
  source: FollowupRun,
): FollowupRun | undefined {
  const queue = getExistingFollowupQueue(key);
  const next = queue?.items.find(
    (item) =>
      !queue.inFlight.has(item) &&
      !isFollowupRunAborted(item) &&
      isRequiredReplyExpectation(item.run.terminalReplyExpectation) &&
      item.strandedReplyRetry !== true,
  );
  if (
    !next ||
    source.operatorAuthority?.participationCeiling ||
    next.operatorAuthority?.participationCeiling ||
    followupMessageRouteIdentityKey(next) !== followupMessageRouteIdentityKey(source) ||
    resolveFollowupAuthorizationKey(next) !== resolveFollowupAuthorizationKey(source)
  ) {
    return undefined;
  }
  next.protectFromQueueOverflow = true;
  return next;
}

function reapplyDeferredOverflow(queue: ReturnType<typeof getFollowupQueue>): void {
  if (
    queue.entries.some((item) => item.injection) ||
    countPendingQueueItems(queue.items, queue.inFlight) <= queue.cap
  ) {
    return;
  }
  // These sources already belong to the queue; cap reconciliation must not
  // reacquire their admission or lose later input to a stale source's authority.
  const items = queue.items;
  for (const item of items) {
    if (item.controllerInput && !queue.inFlight.has(item)) {
      item.controllerInput.payload = "unbound";
    }
  }
  for (const item of items) {
    if (queue.inFlight.has(item) || applyFollowupQueueOverflow(queue, item)) {
      if (item.controllerInput) {
        item.controllerInput.payload = "ready";
      }
    }
  }
}

type MailboxSteerReservation = {
  admit: () => Promise<"steer" | "fallback" | "cancelled">;
  accepted: SessionControllerSourceInjection["accepted"];
  /** Native outcome settled without consumption, or no native handoff occurred. */
  fallback: () => void;
  /** Native outcome settled; accepted/uncertain input must never be replayed. */
  consume: (disposition?: "consumed") => void;
};

export function reserveSteerCandidate(
  key: string,
  run: FollowupRun,
  settings: QueueSettings,
  runFollowup: (run: FollowupRun) => Promise<void>,
): MailboxSteerReservation | undefined {
  if (
    !enqueueFollowupRun(key, run, settings, "message-id", runFollowup, false, {
      steerCandidate: true,
    })
  ) {
    return undefined;
  }
  const input = run.controllerInput!;
  const queue = input.mailbox;
  const injection = beginSessionControllerSourceInjection(input);
  const receipt = input.injection;
  if (!receipt) {
    retainQueuedHistory(run);
    reapplyDeferredOverflow(queue);
    queue.dispatchEnabled = true;
    queue.wake();
    return undefined;
  }
  const finish = (consume: boolean, disposition?: "consumed") => {
    if (input.injection !== receipt) {
      return;
    }
    // Preserve cap reconciliation before the canonical finish can wake selection.
    // The queue adapts payload/custody only; the controller alone settles the receipt.
    const wasClearing = queue.clearing;
    queue.clearing = true;
    try {
      if (consume) {
        input.payload = "unbound";
        delete run.protectFromQueueOverflow;
        completeFollowupRunLifecycle(run, disposition);
      }
      if (!consume) {
        // A settled negative handoff explicitly requests queued execution. Merely
        // remembering the steering callback must leave the mailbox dormant.
        retainQueuedHistory(run);
        queue.dispatchEnabled = true;
      }
      injection.finish(consume);
      reapplyDeferredOverflow(queue);
    } finally {
      queue.clearing = wasClearing;
      queue.wake();
    }
  };
  logMessageQueuedWithBacklogPolicy(
    {
      sessionId: run.run.sessionId,
      sessionKey: key,
      channel: run.originatingChannel ?? run.run.messageProvider,
      source: "followup-queue-steer",
    },
    false,
  );
  return {
    async admit() {
      // Legacy channel signals are carried by FollowupRun, while early RPC
      // sources already compose cancellation into input.abortSignal. Race only
      // pre-handoff admission; a native outcome must never be raced with abort.
      try {
        const admitted = await racePromiseWithAbortSignal(
          injection.admit(),
          resolveFollowupAbortSignal(run),
        );
        if (!admitted) {
          return "cancelled";
        }
        if (isFollowupRunAborted(run) || input.abortSignal.aborted || input.retirementRequested) {
          finish(true);
          return "cancelled";
        }
        return "steer";
      } catch (error) {
        const cancelled = isFollowupRunAborted(run) || input.abortSignal.aborted;
        // No native handoff occurred; only recorded cancellation ends queued custody.
        finish(cancelled);
        if (cancelled) {
          return "cancelled";
        }
        throw error;
      }
    },
    accepted: (accepted, steerNow) => injection.accepted(accepted, steerNow),
    fallback: () => finish(false),
    consume: (disposition) => finish(true, disposition),
  };
}
