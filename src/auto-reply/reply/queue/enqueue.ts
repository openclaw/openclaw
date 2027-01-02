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
import {
  isWaitingForegroundDirectTurn,
  type SessionControllerSourceInjection,
  waitsForChatResult,
} from "../../../sessions/session-controller.contracts.js";
import { notify } from "../../../sessions/session-controller.lifecycle-state.js";
import {
  publishSessionControllerTurn,
  settleSessionControllerSourceInjectionOrder,
} from "../../../sessions/session-controller.mailbox-source.js";
import {
  beginSessionControllerSourceInjection,
  submitSessionControllerInput,
  retireSessionControllerInput,
  findSessionControllerSourceMailbox,
} from "../../../sessions/session-controller.mailbox.js";
import { notifyListeners } from "../../../shared/listeners.js";
import { applyQueueDropPolicy, countPendingQueueItems } from "../../../utils/queue-helpers.js";
import {
  capturePendingGroupHistory,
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

type QueuedInput = NonNullable<FollowupRun["controllerInput"]>;
const displacedGoals = new WeakMap<QueuedInput, (replacement: QueuedInput[]) => void>();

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
  options: EnqueueFollowupRunOptions & { onGoalDisplaced?: (inputs: QueuedInput[]) => void } = {},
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
  const messageId = dedupeMode !== "none" ? normalizeOptionalString(run.messageId) : undefined;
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
    input.retirementRequested ||
    input.abortSignal.aborted
  ) {
    return false;
  }
  try {
    const queue = getFollowupQueue(key, settings, input.mailbox.owner.target);
    if (dedupeMode !== "none" && isRunAlreadyQueued(run, queue.items)) {
      if (!queue.items.some((item) => item.controllerInput === input)) {
        retireSessionControllerInput(input);
      }
      return false;
    }
    const isAutomatic = (item: FollowupRun) => Boolean(item.goalContinuation || item.planFollowup);
    const supersededGoals =
      isAutomatic(run) || input.withdrawalHolds
        ? []
        : queue.items.filter((item) => isAutomatic(item) && !queue.inFlight.has(item));
    const deferOverflow = options.steerCandidate || queue.entries.some((item) => item.injection);
    const skipOverflow = deferOverflow || input.withdrawalHolds > 0;
    const exempt = limitExemptItems(queue);
    if (
      !skipOverflow &&
      queue.dropPolicy === "new" &&
      queue.cap > 0 &&
      countPendingQueueItems(queue.items, exempt) - supersededGoals.length >= queue.cap &&
      (isDiscardableRoomEvent(run) ||
        !queue.items.some((item) => !exempt.has(item) && isDiscardableRoomEvent(item)))
    ) {
      if (isDiscardableRoomEvent(run)) {
        discardOverflowRoomEvent(run, queue);
      } else {
        settleFollowupQueueRefusal(queue, run);
      }
      return false;
    }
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
      displaceGoal(goal.controllerInput!, [input]);
      completeFollowupRunLifecycle(goal);
    }
    const preparingBeforeOverflow = queue.preparing;
    if (!skipOverflow && !applyFollowupQueueOverflow(queue, run)) {
      return false;
    }
    const front =
      options.position === "front" && (!deferOverflow || options.steerCandidate === true);
    queue.lastEnqueuedAt = performance.now();
    queue.lastRun = run.run;
    run.queueAbortSignal = queue.abortController.signal;
    const queuedInput = run.controllerInput!;
    queuedInput.payload = "ready";
    publishSessionControllerTurn(queuedInput, "agent.input.queued");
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
      const displaced = options.onGoalDisplaced;
      if (displaced) {
        displacedGoals.set(recentInput, (replacement) => {
          if (mailbox.recentSources.get(recentMessageIdKey)?.inputInstance === inputInstance) {
            mailbox.recentSources.delete(recentMessageIdKey);
          }
          displaced(replacement);
        });
      }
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
    if (restartIfIdle || (preparingBeforeOverflow && !queue.preparing && queue.dispatchEnabled)) {
      queue.dispatchEnabled = true;
      queue.wake();
    }
    if (queue.owner.lifecycle && waitsForChatResult(input)) {
      notify(queue.owner);
    }
    if (!options.steerCandidate) {
      retainQueuedHistory(run);
      settleSessionControllerSourceInjectionOrder(input, false);
    }
    void capturePendingGroupHistory(run);
    return true;
  } catch (error) {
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

function retireOverflowInput(run: FollowupRun, replacement?: FollowupRun) {
  const input = run.controllerInput;
  if (input) {
    input.payload = "unbound";
    const listeners = input.mailbox.replyTakeovers;
    if (listeners?.size && replacement?.controllerInput) {
      notifyListeners(listeners, { replaced: input, replacement: replacement.controllerInput });
    }
  }
  const disposition = replacement ? "queue-cap-old" : "queue-cap-new";
  run.userTurnTranscriptRecorder?.finishPendingInput?.("cancelled", "overflow");
  run.onQueueDisposition?.(disposition);
  return disposition;
}

function discardOverflowRoomEvent(
  run: FollowupRun,
  queue: ReturnType<typeof getFollowupQueue>,
  candidates: FollowupRun[] = [],
  replacement?: FollowupRun,
): void {
  const contextPreserved =
    queue.dropPolicy === "summarize" && preserveAmbientOverflowContext(run, candidates, queue.cap);
  const disposition = retireOverflowInput(run, replacement);
  diagnosticLogger.info("followup queue discarded ambient room event at capacity", {
    sessionId: run.run.sessionId,
    disposition,
    contextPreserved,
  });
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

function limitExemptItems(queue: ReturnType<typeof getFollowupQueue>): ReadonlySet<FollowupRun> {
  const held = queue.items.filter((item) => item.controllerInput?.withdrawalHolds);
  return new Set([...queue.inFlight, ...held]);
}

function applyFollowupQueueOverflow(
  queue: ReturnType<typeof getFollowupQueue>,
  run: FollowupRun,
): boolean {
  const exempt = limitExemptItems(queue);
  const pendingCount = countPendingQueueItems(queue.items, exempt);
  if (queue.cap > 0 && pendingCount >= queue.cap) {
    const needed = pendingCount - queue.cap + 1;
    const ambient = queue.items
      .filter((item) => !exempt.has(item) && isDiscardableRoomEvent(item))
      .slice(0, needed);
    if (isDiscardableRoomEvent(run) && (queue.dropPolicy === "new" || ambient.length < needed)) {
      discardOverflowRoomEvent(
        run,
        queue,
        queue.items.filter((item) => !exempt.has(item)),
      );
      return false;
    }
    const survivors = queue.items.filter((item) => !exempt.has(item) && !ambient.includes(item));
    for (const item of ambient) {
      discardOverflowRoomEvent(item, queue, [...survivors, run], run);
    }
  }
  const survivors: InternalFollowupRun[] = queue.items;
  const shouldEnqueue = applyQueueDropPolicy<InternalFollowupRun>({
    queue: { items: survivors, cap: queue.cap, dropPolicy: queue.dropPolicy },
    inFlight: exempt,
    onDrop: (dropped) => {
      if (queue.dropPolicy === "summarize") {
        for (const source of dropped) {
          if (source.controllerInput) {
            source.controllerInput.payload = "summary";
          }
        }
        queue.summarySources.push(...dropped);
        queue.droppedCount += dropped.length;
        return;
      }
      for (let i = dropped.length - 1; i >= 0; i--) {
        const item = dropped[i]!;
        if (item.pendingGroupHistory) {
          carryPendingGroupHistory(item, [...survivors.filter((s) => !exempt.has(s)), run]);
        }
      }
      const wasClearing = queue.clearing;
      if (queue.preparing) {
        queue.clearing = true;
      }
      try {
        for (const item of dropped) {
          retireOverflowInput(item, run);
          completeFollowupRunLifecycle(item, { kind: "dropped", reason: "queue-cap-old" });
        }
      } finally {
        queue.clearing = wasClearing;
      }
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

function displaceGoal(input: QueuedInput, replacements: QueuedInput[]) {
  const displaced = displacedGoals.get(input);
  if (!displaced) {
    return;
  }
  displacedGoals.delete(input);
  try {
    displaced(replacements);
  } catch {
    defaultRuntime.error?.("Could not defer the displaced goal continuation");
  }
}

export function yieldToWaitingFollowup(key: string, run: FollowupRun): boolean {
  const input = run.controllerInput;
  const queue = input?.mailbox ?? getExistingFollowupQueue(key);
  if (!queue) {
    return false;
  }
  const waiting = queue.entries.filter(
    (item) =>
      isWaitingForegroundDirectTurn(item) ||
      (item.source &&
        item.payload !== "unbound" &&
        !item.claim &&
        item.phase !== "consumed" &&
        !item.retirementRequested &&
        !isFollowupRunAborted(item.source)),
  );
  if (input && run.goalContinuation && waiting.length) {
    displaceGoal(input, waiting);
  }
  return waiting.length > 0;
}

export function getFollowupQueueDepth(key: string): number {
  const queue = getExistingFollowupQueue(key);
  return queue ? countPendingQueueItems(queue.items, queue.inFlight) : 0;
}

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
  const exempt = limitExemptItems(queue);
  if (
    queue.entries.some((item) => item.injection) ||
    countPendingQueueItems(queue.items, exempt) <= queue.cap
  ) {
    return;
  }
  const items = queue.items;
  for (const item of items) {
    if (item.controllerInput && !exempt.has(item)) {
      item.controllerInput.payload = "unbound";
    }
  }
  for (const item of items) {
    if (exempt.has(item) || applyFollowupQueueOverflow(queue, item)) {
      if (item.controllerInput) {
        if (!exempt.has(item)) {
          void capturePendingGroupHistory(item);
        }
        item.controllerInput.payload = "ready";
      }
    }
  }
}

type MailboxSteerReservation = {
  admit: () => Promise<"steer" | "fallback" | "cancelled">;
  submitted: SessionControllerSourceInjection["submitted"];
  accepted: SessionControllerSourceInjection["accepted"];
  fallback: () => void;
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
    settleSessionControllerSourceInjectionOrder(input, false);
    retainQueuedHistory(run);
    if (!input.withdrawalHolds) {
      reapplyDeferredOverflow(queue);
    }
    queue.dispatchEnabled = true;
    queue.wake();
    return undefined;
  }
  const finish = (consume: boolean, disposition?: "consumed") => {
    if (input.injection !== receipt) {
      return;
    }
    const wasClearing = queue.clearing;
    queue.clearing = true;
    try {
      if (consume) {
        input.payload = "unbound";
        delete run.protectFromQueueOverflow;
        completeFollowupRunLifecycle(run, disposition);
      }
      if (!consume) {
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
        finish(cancelled);
        if (cancelled) {
          return "cancelled";
        }
        throw error;
      }
    },
    submitted: () => injection.submitted(),
    accepted: (accepted, steerNow) => injection.accepted(accepted, steerNow),
    fallback: () => finish(false),
    consume: (disposition) => finish(true, disposition),
  };
}
