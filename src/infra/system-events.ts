import { estimateStringChars } from "@openclaw/normalization-core/cjk-chars";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { SessionEntryCreationOperation } from "../config/sessions/session-accessor.sqlite-entry-cache.types.js";
import type { CronJob } from "../cron/types.js";
import { channelRouteDedupeKey } from "../plugin-sdk/channel-route.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalMap, resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  mergeDeliveryContext,
  normalizeDeliveryContext,
} from "../utils/delivery-context.shared.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import {
  execRequestMatches,
  readExecRequestOwners,
  withExecRequestOwners,
  type ExecRequestIdentity,
} from "./exec-request-context.js";
import { scheduledNoticeBatches, scheduledNoticeStores } from "./scheduled-notice.js";
import { generateSecureUuid } from "./secure-random.js";
import {
  recordSystemEventDeparture,
  recordSystemEventRefusal,
  type SystemEventCapacity,
  type SystemEventDeparture,
} from "./system-event-capacity.js";
import {
  getSystemEventStorePath,
  isSystemEventStoreCurrent,
  registerSystemEventStoreOwner,
  recordSystemEventStoreReplaced,
} from "./system-event-ownership.js";

export type SystemEvent = {
  id?: string;
  text: string;
  ts: number;
  inputProvenance?: InputProvenance;
  contextKey?: string | null;
  deliveryContext?: DeliveryContext;
  deliveryHeld?: boolean;
  sessionStorePath?: string | null;
};

const MAX_EVENTS = 20;
const AUTOMATION_NOTICE_PROMPT_CHARS = 2000;
const AUTOMATION_NOTICE_PROMPT_LIMIT_ERROR =
  `Deferred automation notices for this scheduled occurrence exceed the prompt limit of ${AUTOMATION_NOTICE_PROMPT_CHARS} weighted characters. ` +
  'Shorten the notice or use mode "now".';

export class SystemEventQueueFullError extends Error {
  constructor() {
    super(
      `System event queue is full (${MAX_EVENTS} pending). Let the session process pending events before retrying the notification.`,
    );
    this.name = "SystemEventQueueFullError";
  }
}

type SessionQueue = {
  saturation?: SystemEventCapacity;
  queue: SystemEvent[];
  lastContextKey: string | null;
  wakeRetry?: { waiters: Map<() => void, number>; flush: (slots?: number) => void };
};

const SYSTEM_EVENT_QUEUES_KEY = Symbol.for("openclaw.systemEvents.queues");

const receiptSettlements = resolveGlobalSingleton(
  Symbol.for("openclaw.systemEvents.receiptSettlements"),
  () => new WeakMap<SystemEvent, (adopted: boolean) => void>(),
);

const wakeEvents = resolveGlobalSingleton(
  Symbol.for("openclaw.systemEvents.wakeEvents"),
  () => new WeakSet<SystemEvent>(),
);

const systemEventIdentities = resolveGlobalSingleton(
  Symbol.for("openclaw.systemEvents.identities"),
  () => new WeakMap<SystemEvent, string>(),
);

function settleSystemEventReceipt(event: SystemEvent, adopted: boolean): void {
  const settle = receiptSettlements.get(event);
  receiptSettlements.delete(event);
  settle?.(adopted);
}

type PreparedAutomationNotice = {
  assertCurrent: () => void;
  bindCreation?: (operation: SessionEntryCreationOperation) => () => void;
  release: () => void;
};
type AutomationNoticeOwner = {
  jobId: string;
  separateTurn?: true;
  receiverKey?: string;
  notBeforeRunAtMs?: number;
  durableKey?: string;
  restored?: boolean;
  onSettled?: (adopted: boolean) => void;
  assertCurrent: () => void;
  prepare?: () => Promise<PreparedAutomationNotice>;
  coalescing?: {
    key: string;
    assertCurrent: () => void;
    onCoalesced?: (durableKey: string) => void;
  };
};

const turnOwners = resolveGlobalSingleton(
  Symbol.for("openclaw.systemEvents.turnOwners"),
  () =>
    new WeakMap<
      SystemEvent,
      { cancel: () => void; started: boolean; automation?: AutomationNoticeOwner }
    >(),
  (owners) => {
    for (const [key, entry] of queues) {
      const removed = entry.queue.filter((event) => owners.has(event));
      entry.queue = entry.queue.filter((event) => !owners.has(event));
      resetQueueState(key, entry);
      retireSystemEvents(removed, entry);
    }
  },
);

function retireSystemEvents(
  events: readonly SystemEvent[],
  entry?: SessionQueue,
  reason: SystemEventDeparture = "retired",
): void {
  if (entry?.saturation) {
    recordSystemEventDeparture(entry.saturation, events, wakeEvents, reason);
  }
  for (const event of events) {
    settleSystemEventReceipt(event, false);
    const owner = turnOwners.get(event);
    if (owner && !owner.started) {
      owner.cancel();
    }
  }
}

function clearSystemEventQueues(value: Map<string, SessionQueue>) {
  const removed = [...value.values()].flatMap((entry) => {
    entry.wakeRetry?.flush();
    const events = entry.queue.splice(0);
    recordSystemEventDeparture(entry.saturation, events, wakeEvents, "cancelled");
    return events;
  });
  value.clear();
  retireSystemEvents(removed);
}

const queues = resolveGlobalMap<string, SessionQueue>(
  SYSTEM_EVENT_QUEUES_KEY,
  clearSystemEventQueues,
  "close-only",
);
registerSystemEventStoreOwner(SYSTEM_EVENT_QUEUES_KEY, () => {
  for (const [key, entry] of queues) {
    const removed = entry.queue.filter(
      (event) => !isSystemEventStoreCurrent(key, event.sessionStorePath),
    );
    const retained = entry.queue.filter((event) =>
      isSystemEventStoreCurrent(key, event.sessionStorePath),
    );
    if (retained.length === entry.queue.length) {
      continue;
    }
    entry.queue = retained;
    resetQueueState(key, entry);
    retireSystemEvents(removed, entry);
    recordSystemEventStoreReplaced();
  }
});

type SystemEventOptions = {
  sessionKey: string;
  inputProvenance?: InputProvenance;
  sessionStorePath?: string | null;
  contextKey?: string | null;
  deliveryContext?: DeliveryContext;
  replace?: boolean;
  dedupeText?: string;
};

type ReceiptOptions = { allowDuplicate?: boolean; occurrenceId?: string };

function requireSessionKey(key?: string | null): string {
  const trimmed = normalizeOptionalString(key) ?? "";
  const parsed = parseAgentSessionKey(trimmed);
  if (!parsed) {
    throw new Error("system events require an agent-qualified sessionKey");
  }
  return `agent:${parsed.agentId}:${parsed.rest}`;
}

function normalizeContextKey(key?: string | null): string | null {
  return normalizeOptionalLowercaseString(key) ?? null;
}

function hasCancelledOwner(event: SystemEvent) {
  return readExecRequestOwners(event)?.some((owner) => owner.signal.aborted);
}

function getSessionQueue(sessionKey: string): SessionQueue | undefined {
  const key = requireSessionKey(sessionKey);
  const entry = queues.get(key);
  if (entry) {
    const cancelled = entry.queue.filter(hasCancelledOwner);
    if (cancelled.length > 0) {
      entry.queue = entry.queue.filter((event) => !cancelled.includes(event));
      resetQueueState(key, entry);
      retireSystemEvents(cancelled, entry, "cancelled");
    }
  }
  return queues.get(key);
}

function cloneSystemEvent(event: SystemEvent): SystemEvent {
  return {
    ...event,
    ...(event.deliveryContext ? { deliveryContext: { ...event.deliveryContext } } : {}),
  };
}

export function isSystemEventContextChanged(
  sessionKey: string,
  contextKey?: string | null,
): boolean {
  const existing = getSessionQueue(sessionKey);
  const normalized = normalizeContextKey(contextKey);
  return normalized !== (existing?.lastContextKey ?? null);
}

export function enqueueSystemEventEntry(
  text: string,
  options: SystemEventOptions,
  receiptOptions?: { throwOnFull?: boolean },
): SystemEvent | null {
  const event = enqueueOwnedSystemEventEntry(text, options, receiptOptions);
  return event ? cloneSystemEvent(event) : null;
}

export function enqueueDeferredSystemEventEntry(
  text: string,
  options: SystemEventOptions,
): SystemEvent | null {
  const event = enqueueOwnedSystemEventEntry(text, options, { deferWhenFull: true });
  return event ? cloneSystemEvent(event) : null;
}

function wakeSlots(entry: SessionQueue) {
  return MAX_EVENTS - entry.queue.filter((event) => wakeEvents.has(event)).length;
}

export function hasSystemEventWakeCapacity(
  sessionKey: string,
  options?: { readOnly: true; releasingId?: string },
) {
  // Formatting tool guidance must not retire events or resume waiters.
  const entry = options?.readOnly
    ? queues.get(requireSessionKey(sessionKey))
    : getSessionQueue(sessionKey);
  return (
    !entry ||
    wakeSlots(entry) > 0 ||
    (options?.readOnly === true &&
      entry.queue.some(
        (event) =>
          wakeEvents.has(event) &&
          (hasCancelledOwner(event) ||
            (options.releasingId !== undefined && event.id === options.releasingId)),
      ))
  );
}

export function waitForSystemEventWakeCapacity(sessionKey: string, timeoutMs: number) {
  const entry = getSessionQueue(sessionKey);
  if (!entry || wakeSlots(entry) > 0) {
    return undefined;
  }
  if (!entry.wakeRetry) {
    const waiters = new Map<() => void, number>();
    const flush = (capacity = MAX_EVENTS) => {
      let slots = capacity;
      for (const resume of waiters.keys()) {
        if (slots <= 0) {
          return;
        }
        slots--;
        resume();
      }
      clearTimeout(timer);
      delete entry.wakeRetry;
      waiters.clear();
    };
    const expire = () => {
      const now = performance.now();
      for (const [resume, deadline] of waiters) {
        if (deadline > now) {
          timer = setTimeout(expire, Math.ceil(deadline - now));
          timer.unref?.();
          return;
        }
        waiters.delete(resume);
        resume();
      }
      delete entry.wakeRetry;
    };
    let timer = setTimeout(expire, timeoutMs);
    timer.unref?.();
    entry.wakeRetry = { waiters, flush };
  }
  const retry = entry.wakeRetry;
  if (retry.waiters.size >= MAX_EVENTS) {
    return undefined;
  }
  const ready = createDeferredCore();
  const resume = () => ready.resolve();
  retry.waiters.set(resume, performance.now() + timeoutMs);
  return {
    promise: ready.promise,
    release() {
      if (retry.waiters.delete(resume)) {
        resume();
        retry.flush(wakeSlots(entry));
      }
    },
  };
}

export function enqueueRequiredSystemEventEntry(
  text: string,
  options: SystemEventOptions,
  receiptOptions?: ReceiptOptions,
): SystemEvent | null {
  const event = enqueueOwnedSystemEventEntry(text, options, {
    ...receiptOptions,
    throwOnFull: true,
    wake: true,
  });
  return event ? cloneSystemEvent(event) : null;
}

function rejectDuplicate(trace: SystemEventCapacity["wake"]): null {
  if (trace) {
    trace.duplicate++;
  }
  return null;
}

function enqueueOwnedSystemEventEntry(
  text: string,
  options: SystemEventOptions,
  receiptOptions?: ReceiptOptions & {
    throwOnFull?: boolean;
    wake?: boolean;
    deferWhenFull?: boolean;
  },
): SystemEvent | null {
  const key = requireSessionKey(options.sessionKey);
  if (readExecRequestOwners(options)?.some((owner) => owner.signal.aborted)) {
    return null;
  }
  const sessionStorePath =
    options.sessionStorePath === undefined
      ? getSystemEventStorePath(key)
      : options.sessionStorePath;
  if (!isSystemEventStoreCurrent(key, sessionStorePath)) {
    recordSystemEventStoreReplaced();
    return null;
  }
  let entry = getSessionQueue(key);
  if (!entry) {
    entry = { queue: [], lastContextKey: null };
    queues.set(key, entry);
  }
  const cleaned = text.trim();
  if (!cleaned) {
    return null;
  }
  const wake = receiptOptions?.wake === true;
  const pool = wake ? "wake" : "passive";
  const trace = entry.saturation?.[pool];
  const identity = options.dedupeText?.trim() || cleaned;
  const sameIdentity = (event: SystemEvent) =>
    (systemEventIdentities.get(event) ?? event.text) === identity;
  if (
    receiptOptions?.occurrenceId &&
    entry.queue.some((event) => event.id === receiptOptions.occurrenceId)
  ) {
    return rejectDuplicate(trace);
  }
  const normalizedContextKey = normalizeContextKey(options.contextKey);
  const normalizedDeliveryContext = normalizeDeliveryContext(options.deliveryContext);
  const matches = (event: SystemEvent) =>
    (event.contextKey ?? null) === normalizedContextKey &&
    areDeliveryContextsEqual(event.deliveryContext, normalizedDeliveryContext);
  if (options.replace) {
    if (normalizedContextKey === null) {
      throw new Error("replaced system events require a contextKey");
    }
    const matching = entry.queue.filter(matches);
    if (matching.length === 1 && matching[0] && sameIdentity(matching[0])) {
      return rejectDuplicate(trace);
    }
  } else if (receiptOptions?.allowDuplicate !== true) {
    const duplicate = (event: SystemEvent | undefined) =>
      event !== undefined &&
      !turnOwners.get(event)?.automation &&
      sameIdentity(event) &&
      matches(event);
    if (
      normalizedContextKey === null ? duplicate(entry.queue.at(-1)) : entry.queue.some(duplicate)
    ) {
      return rejectDuplicate(trace);
    }
  }
  const pooled = entry.queue.filter((event) => wakeEvents.has(event) === wake);
  if (pooled.length >= MAX_EVENTS && !(options.replace && pooled.some(matches))) {
    if (receiptOptions?.deferWhenFull) {
      return null;
    }
    const error = new SystemEventQueueFullError();
    recordSystemEventRefusal((entry.saturation ??= {}), pool, pooled, {
      message: error.message,
      occurrenceId: receiptOptions?.occurrenceId,
      sessionKey: key,
      contextKey: normalizedContextKey,
      deliveryKey: normalizedDeliveryContext
        ? channelRouteDedupeKey(normalizedDeliveryContext)
        : undefined,
      replace: options.replace === true,
      limit: MAX_EVENTS,
    });
    if (receiptOptions?.throwOnFull) {
      throw error;
    }
    return null;
  }
  const replaced = options.replace ? entry.queue.filter(matches) : [];
  if (replaced.length > 0) {
    entry.queue = entry.queue.filter((event) => !matches(event));
  }
  if (normalizedContextKey !== null) {
    entry.lastContextKey = normalizedContextKey;
  }
  const event: SystemEvent = withExecRequestOwners(
    {
      id: receiptOptions?.occurrenceId ?? generateSecureUuid(),
      text: cleaned,
      ts: Date.now(),
      ...(options.inputProvenance ? { inputProvenance: options.inputProvenance } : {}),
      ...(sessionStorePath === undefined ? {} : { sessionStorePath }),
      contextKey: normalizedContextKey,
      deliveryContext: normalizedDeliveryContext,
    },
    readExecRequestOwners(options),
  );
  if (wake) {
    wakeEvents.add(event);
  }
  if (identity !== cleaned) {
    systemEventIdentities.set(event, identity);
  }
  entry.queue.push(event);
  if (trace) {
    trace.accepted++;
    trace.pending++;
  }
  retireSystemEvents(replaced, entry, "replaced");
  return event;
}

export function enqueueSystemEvent(text: string, options: SystemEventOptions) {
  return enqueueOwnedSystemEventEntry(text, options) !== null;
}

export function claimSystemEventTurn(
  sessionKey: string,
  occurrences: readonly SystemEvent[],
  cancel: () => void,
  agentId?: string,
) {
  const key = requireSessionKey(sessionKey);
  if (agentId && parseAgentSessionKey(key)?.agentId !== agentId) {
    return undefined;
  }
  const queue = getSessionQueue(key)?.queue;
  const ids = new Set(occurrences.map((occurrence) => occurrence.id));
  if (
    !queue ||
    ids.size === 0 ||
    ids.size > MAX_EVENTS ||
    ids.size !== occurrences.length ||
    ids.has(undefined)
  ) {
    return undefined;
  }
  const events: SystemEvent[] = [];
  for (const occurrence of occurrences) {
    const event = queue.find((entry) => entry.id === occurrence.id);
    if (!event || turnOwners.has(event)) {
      return undefined;
    }
    events.push(event);
  }
  let cancelled = false;
  const owner = {
    cancel: () => {
      if (!cancelled) {
        cancelled = true;
        cancel();
      }
    },
    started: false,
  };
  for (const event of events) {
    turnOwners.set(event, owner);
  }
  const currentEvents = () => {
    const current = getSessionQueue(key)?.queue;
    return owner.started
      ? []
      : events.filter((event) => turnOwners.get(event) === owner && current?.includes(event));
  };
  const adopt = (selected: SystemEvent[]) => {
    owner.started = true;
    adoptSelectedSystemEventEntries(key, selected);
  };
  return {
    start() {
      const current = currentEvents();
      if (current.length !== events.length) {
        throw new Error("Session event occurrence was cancelled before admission");
      }
      adopt(current);
    },
    settleStarted: () => adopt(currentEvents()),
    rekeyForBatch(text: string) {
      const [event] = currentEvents();
      if (
        events.length !== 1 ||
        !event ||
        !wakeEvents.has(event) ||
        receiptSettlements.has(event)
      ) {
        return undefined;
      }
      // Reuse one occupied slot so waiters only see the capacity the batch actually frees.
      event.id = generateSecureUuid();
      event.text = text;
      return cloneSystemEvent(event);
    },
    cancel: () =>
      consumeSelectedSystemEventEntriesCore(key, currentEvents(), undefined, "cancelled").length >
      0,
    release() {
      const current = currentEvents();
      for (const event of current) {
        turnOwners.delete(event);
      }
      return current.length > 0;
    },
  };
}

export function isSystemEventTurnOwned(sessionKey: string, occurrence: SystemEvent): boolean {
  const event = getSessionQueue(sessionKey)?.queue.find((entry) => entry.id === occurrence.id);
  return event !== undefined && turnOwners.has(event);
}

export function enqueueAutomationSystemEvent(
  text: string,
  options: SystemEventOptions,
  automation: AutomationNoticeOwner,
  pacedNoticeIds?: ReadonlySet<string>,
): "queued" | "coalesced" {
  automation.assertCurrent();
  if (
    automation.durableKey !== undefined &&
    getSessionQueue(options.sessionKey)?.queue.some(
      (event) => turnOwners.get(event)?.automation?.durableKey === automation.durableKey,
    )
  ) {
    return "coalesced";
  }
  const coalescing = automation.separateTurn ? undefined : automation.coalescing;
  if (coalescing && !automation.restored) {
    coalescing.assertCurrent();
    for (const event of getSessionQueue(requireSessionKey(options.sessionKey))?.queue ?? []) {
      const owner = turnOwners.get(event);
      const previous = owner?.automation;
      if (
        owner?.started ||
        event.text !== text.trim() ||
        previous?.jobId !== automation.jobId ||
        previous.notBeforeRunAtMs !== automation.notBeforeRunAtMs ||
        previous.coalescing?.key !== coalescing.key
      ) {
        continue;
      }
      try {
        previous.coalescing.assertCurrent();
      } catch {
        continue;
      }
      coalescing.assertCurrent();
      if (previous.durableKey) {
        coalescing.onCoalesced?.(previous.durableKey);
      }
      return "coalesced";
    }
  }
  let pendingChars = estimateStringChars(text.trim());
  if (!automation.restored && !automation.separateTurn) {
    for (const pending of getSessionQueue(options.sessionKey)?.queue ?? []) {
      const owner = turnOwners.get(pending)?.automation;
      if (
        !owner?.separateTurn &&
        owner?.jobId === automation.jobId &&
        owner.notBeforeRunAtMs === automation.notBeforeRunAtMs &&
        (!pacedNoticeIds || !owner.durableKey || pacedNoticeIds.has(owner.durableKey))
      ) {
        pendingChars += 1 + estimateStringChars(pending.text);
      }
    }
  }
  if (pendingChars > AUTOMATION_NOTICE_PROMPT_CHARS) {
    throw new Error(AUTOMATION_NOTICE_PROMPT_LIMIT_ERROR);
  }
  const event = enqueueOwnedSystemEventEntry(text, options, {
    allowDuplicate: true,
    throwOnFull: true,
    wake: true,
  });
  if (!event) {
    throw new Error("Deferred automation event was not accepted");
  }
  turnOwners.set(event, { cancel: () => {}, started: false, automation });
  if (automation.onSettled) {
    receiptSettlements.set(event, automation.onSettled);
  }
  return "queued";
}

export function withdrawAutomationSystemEvents(field: "durableKey" | "receiverKey", key: string) {
  for (const [sessionKey, { queue }] of queues) {
    const notices = queue.filter((event) => turnOwners.get(event)?.automation?.[field] === key);
    if (notices.length) {
      consumeSelectedSystemEventEntriesCore(sessionKey, notices, undefined, "cancelled");
    }
  }
}

export function automationEndsAfterSuccess(job: Pick<CronJob, "schedule" | "trigger">) {
  return job.schedule.kind === "at" || job.trigger?.once === true;
}

export async function prepareAutomationSystemEvents(
  sessionKey: string,
  job: Pick<CronJob, "id" | "schedule" | "trigger">,
  runAtMs?: number,
  onAdopt?: () => void,
) {
  let selected: SystemEvent[] = [];
  let overflowIds: Set<string> | undefined;
  let promptChars = 0;
  const due: { event: SystemEvent; owner: AutomationNoticeOwner }[] = [];
  for (const event of getSessionQueue(sessionKey)?.queue ?? []) {
    const owner = turnOwners.get(event)?.automation;
    if (
      owner?.jobId !== job.id ||
      owner.separateTurn ||
      (owner.notBeforeRunAtMs !== undefined &&
        (runAtMs === undefined || runAtMs < owner.notBeforeRunAtMs))
    ) {
      continue;
    }
    due.push({ event, owner });
  }
  if (due.length > 1 && due.every(({ owner }) => owner.durableKey !== undefined)) {
    due.sort((a, b) => a.owner.durableKey!.localeCompare(b.owner.durableKey!));
  }
  const singleOccurrence =
    automationEndsAfterSuccess(job) &&
    due.every(({ owner }) => owner.notBeforeRunAtMs === due[0]!.owner.notBeforeRunAtMs);
  for (const { event, owner } of due) {
    const nextChars = promptChars + (selected.length ? 1 : 0) + estimateStringChars(event.text);
    if (overflowIds || nextChars > AUTOMATION_NOTICE_PROMPT_CHARS) {
      if (selected.length === 0 || singleOccurrence) {
        throw new Error(AUTOMATION_NOTICE_PROMPT_LIMIT_ERROR);
      }
      overflowIds ??= new Set();
      if (owner.durableKey) {
        overflowIds.add(owner.durableKey);
      }
      continue;
    }
    selected.push(event);
    promptChars = nextChars;
  }
  const leases: PreparedAutomationNotice[] = [];
  let creationChecks: Array<() => void> | undefined;
  let released = false;
  const release = () => {
    released = true;
    for (const lease of leases.splice(0)) {
      lease.release();
    }
  };
  const assertCurrent = () => {
    if (released) {
      throw new Error("Deferred automation notice preparation was released");
    }
    for (const assertLeaseCurrent of creationChecks ?? leases.map((lease) => lease.assertCurrent)) {
      assertLeaseCurrent();
    }
    for (const event of selected) {
      if (!getSessionQueue(sessionKey)?.queue.includes(event)) {
        throw new Error("Deferred automation notice was cancelled before execution");
      }
      turnOwners.get(event)!.automation!.assertCurrent();
    }
  };
  try {
    for (const event of selected) {
      let lease: PreparedAutomationNotice | undefined;
      try {
        const owner = turnOwners.get(event)?.automation;
        owner?.assertCurrent();
        lease = await owner?.prepare?.();
        lease?.assertCurrent();
        owner?.assertCurrent();
      } catch (error) {
        lease?.release();
        const { isSessionDeliveryGenerationRevokedError } =
          await import("../config/sessions/session-delivery-generation.js");
        if (!isSessionDeliveryGenerationRevokedError(error)) {
          throw error;
        }
        consumeSelectedSystemEventEntries(sessionKey, [event]);
        selected = selected.filter((candidate) => candidate !== event);
        continue;
      }
      if (lease) {
        leases.push(lease);
      }
    }
    assertCurrent();
  } catch (error) {
    release();
    throw error;
  }
  const pending = selected.flatMap((event) => {
    const owner = turnOwners.get(event)?.automation;
    const handoff = owner?.durableKey && scheduledNoticeStores.get(owner.assertCurrent);
    return owner?.durableKey && handoff
      ? [{ event, key: owner.durableKey, receiver: owner.receiverKey, handoff }]
      : [];
  });
  const first = pending[0];
  if (first && runAtMs !== undefined) {
    let awaitingSubmission: string[] | undefined;
    scheduledNoticeBatches.set(assertCurrent, {
      async markExposure(assertOccurrenceCurrent, source) {
        if (pending.some((notice) => notice.receiver !== first.receiver)) {
          throw new Error("Scheduled notices belong to different inboxes");
        }
        const keys = pending.map((notice) => notice.key);
        await first.handoff.prepare(
          keys,
          assertOccurrenceCurrent,
          source === "transport" ? runAtMs : undefined,
        );
        if (source === "transport") {
          awaitingSubmission = keys;
          return;
        }
        const exposed = pending.map((notice) => notice.event);
        consumeSelectedSystemEventEntries(sessionKey, exposed);
        selected = selected.filter((event) => !exposed.includes(event));
      },
      async restoreUnsubmitted() {
        if (
          awaitingSubmission &&
          (await first.handoff.restore(awaitingSubmission, assertCurrent)) === false
        ) {
          return runAtMs;
        }
        return undefined;
      },
    });
  }
  const settleStarted = () => {
    for (const event of selected) {
      const owner = turnOwners.get(event);
      if (owner) {
        owner.started = true;
      }
    }
    onAdopt?.();
    adoptSelectedSystemEventEntries(sessionKey, selected);
    release();
  };
  return {
    events: selected.map(cloneSystemEvent),
    overflowIds,
    assertCurrent,
    release,
    bindCreation(operation: SessionEntryCreationOperation) {
      assertCurrent();
      if (creationChecks) {
        throw new Error("Deferred automation notices already belong to a creation operation");
      }
      creationChecks = leases.map(
        (lease) => lease.bindCreation?.(operation) ?? lease.assertCurrent,
      );
      return assertCurrent;
    },
    start() {
      assertCurrent();
      settleStarted();
    },
    settleStarted,
  };
}

export function enqueueSystemEventWithReceipt(
  text: string,
  options: SystemEventOptions,
  receiptOptions?: ReceiptOptions & {
    onSettled?: (adopted: boolean) => void;
  },
): (() => boolean) | null {
  const event = enqueueOwnedSystemEventEntry(text, options, {
    ...receiptOptions,
    throwOnFull: true,
  });
  if (!event) {
    return null;
  }
  const sessionKey = requireSessionKey(options.sessionKey);
  if (receiptOptions?.onSettled) {
    receiptSettlements.set(event, receiptOptions.onSettled);
  }
  return () => consumeSelectedSystemEventEntries(sessionKey, [event]).length > 0;
}

export function drainSystemEventEntries(sessionKey: string): SystemEvent[] {
  return drainSystemEventsWith(sessionKey, cloneSystemEvent);
}

function drainSystemEventsWith<T>(sessionKey: string, project: (event: SystemEvent) => T): T[] {
  const key = requireSessionKey(sessionKey);
  const entry = getSessionQueue(key);
  if (!entry || entry.queue.length === 0) {
    return [];
  }
  const removed = entry.queue.splice(0);
  entry.wakeRetry?.flush();
  entry.lastContextKey = null;
  queues.delete(key);
  retireSystemEvents(removed, entry, "drained");
  return removed.map(project);
}

function areDeliveryContextsEqual(left?: DeliveryContext, right?: DeliveryContext): boolean {
  if (!left && !right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  return channelRouteDedupeKey(left) === channelRouteDedupeKey(right);
}

function matchesConsumedSystemEvent(queued: SystemEvent, consumed: SystemEvent): boolean {
  if (consumed.id !== undefined) {
    return queued.id === consumed.id;
  }
  return (
    queued.text === consumed.text &&
    queued.ts === consumed.ts &&
    (queued.contextKey ?? null) === (consumed.contextKey ?? null) &&
    areDeliveryContextsEqual(queued.deliveryContext, consumed.deliveryContext)
  );
}

function resetQueueState(key: string, entry: SessionQueue) {
  entry.wakeRetry?.flush(wakeSlots(entry));
  if (entry.queue.length === 0) {
    entry.lastContextKey = null;
    queues.delete(key);
    return;
  }
  entry.lastContextKey =
    entry.queue.findLast((event) => event.contextKey != null)?.contextKey ?? null;
}

export function consumeSelectedSystemEventEntries(
  sessionKey: string,
  consumedEntries: readonly SystemEvent[],
  options?: { deferredEventIds?: readonly string[] },
): SystemEvent[] {
  return consumeSelectedSystemEventEntriesCore(sessionKey, consumedEntries, options, "retired");
}

export function adoptSelectedSystemEventEntries(
  sessionKey: string,
  consumedEntries: readonly SystemEvent[],
): SystemEvent[] {
  return consumeSelectedSystemEventEntriesCore(sessionKey, consumedEntries, undefined, "adopted");
}

function consumeSelectedSystemEventEntriesCore(
  sessionKey: string,
  consumedEntries: readonly SystemEvent[],
  options: { deferredEventIds?: readonly string[] } | undefined,
  reason: "adopted" | "retired" | "cancelled",
): SystemEvent[] {
  const key = requireSessionKey(sessionKey);
  const entry = getSessionQueue(key);
  if (!entry || entry.queue.length === 0 || consumedEntries.length === 0) {
    return [];
  }
  const deferredIds = new Set(options?.deferredEventIds);
  const selected: SystemEvent[] = [];
  const retired: SystemEvent[] = [];
  for (const consumed of consumedEntries) {
    const index = entry.queue.findIndex((event) => matchesConsumedSystemEvent(event, consumed));
    if (index === -1) {
      continue;
    }
    const event = entry.queue[index];
    if (event) {
      if (reason === "adopted") {
        settleSystemEventReceipt(event, true);
      }
      if (!event.id || !deferredIds.has(event.id)) {
        entry.queue.splice(index, 1);
        retired.push(event);
      }
      selected.push(cloneSystemEvent(event));
    }
  }
  resetQueueState(key, entry);
  retireSystemEvents(retired, entry, reason);
  return selected;
}

export function drainSystemEvents(sessionKey: string): string[] {
  return drainSystemEventsWith(sessionKey, (event) => event.text);
}

export function peekSystemEventEntries(sessionKey: string): SystemEvent[] {
  return getSessionQueue(sessionKey)?.queue.map(cloneSystemEvent) ?? [];
}

export function peekExecRequestSystemEventEntries(
  target: ExecRequestIdentity,
): Array<{ sessionKey: string; events: SystemEvent[] }> {
  const selected = [];
  for (const sessionKey of queues.keys()) {
    const events = peekSystemEventEntries(sessionKey).filter((event) =>
      readExecRequestOwners(event)?.some((owner) => execRequestMatches(owner, target)),
    );
    if (events.length > 0) {
      selected.push({ sessionKey, events });
    }
  }
  return selected;
}

export function peekSystemEvents(sessionKey: string): string[] {
  return getSessionQueue(sessionKey)?.queue.map((event) => event.text) ?? [];
}

export function hasSystemEvents(sessionKey: string) {
  return (getSessionQueue(sessionKey)?.queue.length ?? 0) > 0;
}

export function resolveSystemEventDeliveryContext(
  events: readonly SystemEvent[],
): DeliveryContext | undefined {
  let resolved: DeliveryContext | undefined;
  for (const event of events) {
    resolved = mergeDeliveryContext(event.deliveryContext, resolved);
  }
  return resolved;
}

export function resetSystemEventsForTest() {
  clearSystemEventQueues(queues);
}

export function peekDeliverableSystemEventEntries(sessionKey: string): SystemEvent[] {
  return peekSystemEventEntries(sessionKey).filter(
    (event) => !event.deliveryHeld && !isSystemEventTurnOwned(sessionKey, event),
  );
}
