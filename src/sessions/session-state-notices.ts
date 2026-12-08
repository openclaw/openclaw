/** Stale-state notice text, coalescing keys, and watcher eligibility. */
import { createInboundDebouncer } from "../auto-reply/inbound-debounce.js";
import {
  assertSessionEventTargetCurrent,
  captureSessionEventTargetForHost,
  combineSessionEventTargetsForHost,
  enqueueSessionEventForHost,
  type SessionEventTarget,
} from "../auto-reply/reply/session-event-handoff.js";
import { isSystemEventStoreCurrent } from "../infra/system-event-ownership.js";
import {
  enqueueSystemEventEntry,
  peekSystemEventEntries,
  type SystemEvent,
} from "../infra/system-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { channelRouteDedupeKey } from "../plugin-sdk/channel-route.js";
import { isSubagentSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { isSessionStateWatchAddress } from "./session-state-events.watch-address.js";
import {
  acknowledgeSessionStateNoticesInWorker,
  consumeAmbientSessionStateNoticesInWorker,
} from "./session-state-notice-acknowledgment.js";
import {
  AMBIENT_SESSION_STATE_CONTEXT_KEY,
  AMBIENT_SESSION_STATE_BATCH_LIMIT,
  decodeSessionStateNoticeText,
  sessionStateNoticeText,
} from "./session-state-notice-text.js";

const SESSION_STATE_CONTEXT_PREFIX = "session-state:";
const log = createSubsystemLogger("sessions/state-notices");
type PendingNotice = {
  sessionKey: string;
  changedSessionKey: string;
  agentId: string;
  target: SessionEventTarget;
  occurrence: SystemEvent;
};

function noticeKey(notice: PendingNotice): string {
  return JSON.stringify([
    notice.sessionKey,
    notice.target.storePath,
    notice.target.sessionId,
    notice.target.lifecycleRevision,
    notice.target.generation,
    notice.target.chatType,
    channelRouteDedupeKey(notice.target.deliveryContext),
  ]);
}

const notices = resolveGlobalSingleton(
  Symbol.for("openclaw.sessionStateNotices"),
  () => {
    const pendingNotices = new Set<PendingNotice>();
    const debouncer = createInboundDebouncer<PendingNotice>({
      debounceMs: 20_000,
      maxWaitMs: 20_000,
      buildKey: noticeKey,
      onCancel: (items) => {
        for (const item of items) {
          pendingNotices.delete(item);
        }
      },
      onFlush: (items, createFlush) => {
        for (const item of items) {
          pendingNotices.delete(item);
        }
        return createFlush({
          dispatch: async (lifecycle) => {
            const latest = items.at(-1);
            if (!latest) {
              return;
            }
            const pending = peekSystemEventEntries(latest.sessionKey);
            // A user turn or store replacement can consume the notice before admission.
            const selected = items.filter((item) =>
              pending.some((event) => event.id === item.occurrence.id),
            );
            if (selected.length > 0) {
              const target = combineSessionEventTargetsForHost(selected.map((item) => item.target));
              const occurrences = selected.map((item) => item.occurrence);
              const receipt = enqueueSessionEventForHost(
                occurrences.map((event) => event.text).join("\n"),
                {
                  agentId: latest.agentId,
                  sessionKey: latest.sessionKey,
                  source: "session_state",
                  replyExpectation: "optional",
                  expectedTarget: target,
                  occurrences,
                  preserveOccurrenceOnRejection: true,
                  onAdopted: async () => {
                    await lifecycle.onAdopted();
                    await acknowledgeSessionStateNoticesInWorker(
                      latest.sessionKey,
                      selected.map((item) => ({
                        targetSessionKey: item.changedSessionKey,
                        watcherStorePath: item.occurrence.sessionStorePath ?? null,
                      })),
                      enqueueSessionStateNotice,
                      { assertCurrent: () => assertSessionEventTargetCurrent(target) },
                    );
                  },
                },
              );
              const outcome = await receipt.settled;
              if (outcome.status === "failed") {
                throw new Error(outcome.error ?? "Session state notice failed");
              }
              // Cancellation leaves unconsumed notices for an ordinary turn or the next sweep.
            }
          },
        });
      },
      onError: (error) => log.warn(`Session state notice was not delivered: ${String(error)}`),
    });
    return {
      enqueue(notice: PendingNotice) {
        pendingNotices.add(notice);
        return runInDetachedAsyncContext(() => debouncer.enqueue(notice));
      },
      async close() {
        for (const key of new Set([...pendingNotices].map(noticeKey))) {
          debouncer.cancelKey(key);
        }
        pendingNotices.clear();
        await debouncer.drain();
      },
    };
  },
  (owner) => owner.close(),
);

export function decodeSessionStateNoticeContextKey(contextKey: string): string | undefined {
  if (!contextKey.startsWith(SESSION_STATE_CONTEXT_PREFIX)) {
    return undefined;
  }
  const encoded = contextKey.slice(SESSION_STATE_CONTEXT_PREFIX.length);
  if (!encoded || encoded.length % 2 !== 0 || !/^[0-9a-f]+$/.test(encoded)) {
    return undefined;
  }
  // The notice writer always encodes a valid UTF-8 session key, so a
  // payload that fails strict UTF-8 decoding is corrupt: fail closed instead of
  // letting U+FFFD collisions acknowledge an unrelated watcher cursor.
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Buffer.from(encoded, "hex"),
    );
  } catch {
    return undefined;
  }
}

type AmbientSessionStateNotice = { targetSessionKey: string; lastSeenSequence: number };

function readAmbientSessionStateNotices(text: string): AmbientSessionStateNotice[] {
  return text
    .split("\n")
    .slice(0, AMBIENT_SESSION_STATE_BATCH_LIMIT)
    .flatMap((line) => decodeSessionStateNoticeText(line) ?? []);
}

export async function consumeAmbientSessionStateNotices(
  watcherSessionKey: string,
  event: SystemEvent,
): Promise<string | undefined> {
  const batchNotices = readAmbientSessionStateNotices(event.text).filter((notice) =>
    isSessionStateWatchAddress({ watcherSessionKey, ...notice }),
  );
  try {
    const followups = await consumeAmbientSessionStateNoticesInWorker(
      watcherSessionKey,
      event.sessionStorePath ?? null,
      batchNotices.map(({ targetSessionKey }) => ({
        targetSessionKey,
        watcherStorePath: event.sessionStorePath ?? null,
      })),
    );
    for (const notice of followups) {
      enqueueSessionStateNotice(notice);
    }
  } catch (error) {
    log.warn(`Ambient session state notices were not acknowledged: ${String(error)}`);
  }
  return (
    batchNotices
      .map((notice) => sessionStateNoticeText(notice.targetSessionKey, notice.lastSeenSequence))
      .join("\n") || undefined
  );
}

export function enqueueSessionStateNotice(params: {
  watcherSessionKey: string;
  watcherStorePath?: string | null;
  targetSessionKey: string;
  lastSeenSequence: number;
  queueOnly?: boolean;
  suppressWake?: boolean;
}): void {
  const agentId = parseAgentSessionKey(params.watcherSessionKey)?.agentId;
  if (!agentId || !isSessionStateWatchAddress(params)) {
    return;
  }
  const storePath = params.watcherStorePath ?? null;
  // Keep accepted targets in the batch even if their watches are promoted.
  // The durable cursors retain additional groups until an ordinary turn makes room.
  const pendingEvents = peekSystemEventEntries(params.watcherSessionKey);
  const targetContextKey = `${SESSION_STATE_CONTEXT_PREFIX}${Buffer.from(params.targetSessionKey, "utf8").toString("hex")}`;
  if (params.queueOnly && pendingEvents.some((event) => event.contextKey === targetContextKey)) {
    return;
  }
  const batch = pendingEvents.find(
    (event) =>
      event.contextKey === AMBIENT_SESSION_STATE_CONTEXT_KEY &&
      event.sessionStorePath === storePath,
  );
  const pending = batch ? readAmbientSessionStateNotices(batch.text) : [];
  const index = pending.findIndex((notice) => notice.targetSessionKey === params.targetSessionKey);
  if (index >= 0 && pending[index]?.lastSeenSequence === params.lastSeenSequence) {
    return;
  }
  if (params.queueOnly) {
    const notice = {
      targetSessionKey: params.targetSessionKey,
      lastSeenSequence: params.lastSeenSequence,
    };
    if (index >= 0) {
      pending[index] = notice;
    } else if (pending.length < AMBIENT_SESSION_STATE_BATCH_LIMIT) {
      pending.push(notice);
    } else {
      return;
    }
    enqueueSystemEventEntry(
      pending
        .map((item) => sessionStateNoticeText(item.targetSessionKey, item.lastSeenSequence))
        .join("\n"),
      {
        sessionKey: params.watcherSessionKey,
        sessionStorePath: storePath,
        contextKey: AMBIENT_SESSION_STATE_CONTEXT_KEY,
        replace: true,
      },
    );
    return;
  }
  const occurrence = enqueueSystemEventEntry(
    sessionStateNoticeText(params.targetSessionKey, params.lastSeenSequence),
    {
      sessionKey: params.watcherSessionKey,
      sessionStorePath: storePath,
      contextKey: targetContextKey,
      ...(params.suppressWake ? { replace: true } : {}),
    },
  );
  // Replayed and nested-session notices remain context for the next ordinary turn.
  if (!occurrence || params.suppressWake || isSubagentSessionKey(params.watcherSessionKey)) {
    return;
  }
  const assertCurrent = () => {
    if (!isSystemEventStoreCurrent(params.watcherSessionKey, storePath)) {
      throw new Error("Session state notice watcher store was replaced");
    }
  };
  void captureSessionEventTargetForHost(agentId, params.watcherSessionKey, { assertCurrent })
    .then((target) => {
      assertCurrent();
      if (
        peekSystemEventEntries(params.watcherSessionKey).some((event) => event.id === occurrence.id)
      ) {
        return notices.enqueue({
          sessionKey: params.watcherSessionKey,
          changedSessionKey: params.targetSessionKey,
          agentId,
          target,
          occurrence,
        });
      }
      return undefined;
    })
    .catch((error: unknown) => log.warn(`Session state notice was not admitted: ${String(error)}`));
}
