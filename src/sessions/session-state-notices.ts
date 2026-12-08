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
import { acknowledgeSessionStateNoticesInWorker } from "./session-state-notice-acknowledgment.js";
import { sessionStateNoticeText } from "./session-state-notice-text.js";

const SESSION_STATE_CONTEXT_PREFIX = "session-state:";
const SESSION_STATE_AMBIENT_SUMMARY_CONTEXT_KEY = "session-state-ambient:";
const SESSION_STATE_AMBIENT_SUMMARY_HEADER =
  "Recent watched session changes (bounded summary; older entries may be omitted):";
const SESSION_STATE_AMBIENT_SUMMARY_MAX_CHARS = 8192;
const ambientSummaryEntries = new WeakMap<SystemEvent, Map<string, string>>();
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

export function decodeSessionStateNoticeTargetKeys(
  event: Pick<SystemEvent, "contextKey" | "text">,
): string[] {
  if (!event.contextKey) {
    return [];
  }
  if (event.contextKey === SESSION_STATE_AMBIENT_SUMMARY_CONTEXT_KEY) {
    const tracked = ambientSummaryEntries.get(event as SystemEvent);
    return tracked ? [...tracked.keys()] : [];
  }
  const single = decodeSessionStateNoticeContextKey(event.contextKey);
  return single === undefined ? [] : [single];
}

function enqueueCoalescedAmbientSessionStateNotice(params: {
  watcherSessionKey: string;
  storePath: string | null;
  targetSessionKey: string;
  lastSeenSequence: number;
}): void {
  const pending = peekSystemEventEntries(params.watcherSessionKey).find(
    (event) =>
      event.contextKey === SESSION_STATE_AMBIENT_SUMMARY_CONTEXT_KEY &&
      (event.sessionStorePath ?? null) === params.storePath,
  );
  const existing = pending ? ambientSummaryEntries.get(pending) : undefined;
  const entries = new Map<string, string>(existing);
  entries.set(
    params.targetSessionKey,
    sessionStateNoticeText(params.targetSessionKey, params.lastSeenSequence),
  );
  let text = [SESSION_STATE_AMBIENT_SUMMARY_HEADER, ...entries.values()].join("\n");
  while (text.length > SESSION_STATE_AMBIENT_SUMMARY_MAX_CHARS && entries.size > 1) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    entries.delete(oldestKey);
    text = [SESSION_STATE_AMBIENT_SUMMARY_HEADER, ...entries.values()].join("\n");
  }
  const occurrence = enqueueSystemEventEntry(text, {
    sessionKey: params.watcherSessionKey,
    sessionStorePath: params.storePath,
    contextKey: SESSION_STATE_AMBIENT_SUMMARY_CONTEXT_KEY,
    replace: true,
  });
  if (occurrence) {
    ambientSummaryEntries.set(occurrence, entries);
  }
}

export function enqueueSessionStateNotice(params: {
  watcherSessionKey: string;
  watcherStorePath?: string | null;
  targetSessionKey: string;
  lastSeenSequence: number;
  queueOnly?: boolean;
}): void {
  const agentId = parseAgentSessionKey(params.watcherSessionKey)?.agentId;
  if (!agentId || !isSessionStateWatchAddress(params)) {
    return;
  }
  const storePath = params.watcherStorePath ?? null;
  if (params.queueOnly) {
    enqueueCoalescedAmbientSessionStateNotice({
      watcherSessionKey: params.watcherSessionKey,
      storePath,
      targetSessionKey: params.targetSessionKey,
      lastSeenSequence: params.lastSeenSequence,
    });
    return;
  }
  const occurrence = enqueueSystemEventEntry(
    sessionStateNoticeText(params.targetSessionKey, params.lastSeenSequence),
    {
      sessionKey: params.watcherSessionKey,
      sessionStorePath: storePath,
      contextKey: `${SESSION_STATE_CONTEXT_PREFIX}${Buffer.from(params.targetSessionKey, "utf8").toString("hex")}`,
    },
  );
  // Ambient group and nested-session notices remain context for the next ordinary turn.
  if (!occurrence || isSubagentSessionKey(params.watcherSessionKey)) {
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
