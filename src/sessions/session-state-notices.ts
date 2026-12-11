/** Stale-state notice text, coalescing keys, and watcher eligibility. */
import { createInboundDebouncer } from "../auto-reply/inbound-debounce.js";
import {
  assertSessionEventTargetCurrent,
  captureSessionEventTargetForHost,
  combineSessionEventTargetsForHost,
  enqueueSessionEventForHost,
  type SessionEventTarget,
} from "../auto-reply/reply/session-event-handoff.js";
import type { GatewayContextResolver } from "../gateway/server-methods/types.js";
import { isSystemEventStoreCurrent } from "../infra/system-event-ownership.js";
import {
  enqueueDeferredSystemEventEntry,
  enqueueSystemEventEntry,
  peekSystemEventEntries,
  type SystemEvent,
} from "../infra/system-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { channelRouteDedupeKey } from "../plugin-sdk/channel-route.js";
import {
  getCanonicalGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import { isSubagentSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { isSessionStateWatchAddress } from "./session-state-events.watch-address.js";
import { acknowledgeSessionStateNoticesInWorker } from "./session-state-notice-acknowledgment.js";
import { sessionStateNoticeText } from "./session-state-notice-text.js";

const SESSION_STATE_CONTEXT_PREFIX = "session-state:";
const log = createSubsystemLogger("sessions/state-notices");
const gatewayOwnerIds = new WeakMap<GatewayContextResolver, number>();
let nextGatewayOwnerId = 1;

type PendingNotice = {
  sessionKey: string;
  changedSessionKey: string;
  agentId: string;
  target: SessionEventTarget;
  occurrence: SystemEvent;
  resolveGatewayContext?: GatewayContextResolver;
};

function gatewayOwnerKey(resolver: GatewayContextResolver | undefined): number {
  const canonical = resolver
    ? (getCanonicalGatewayContextResolver(resolver) ?? resolver)
    : undefined;
  if (!canonical) {
    return 0;
  }
  let id = gatewayOwnerIds.get(canonical);
  if (id === undefined) {
    id = nextGatewayOwnerId++;
    gatewayOwnerIds.set(canonical, id);
  }
  return id;
}

function noticeKey(notice: PendingNotice): string {
  return JSON.stringify([
    notice.sessionKey,
    notice.target.storePath,
    notice.target.sessionId,
    notice.target.lifecycleRevision,
    notice.target.generation,
    notice.target.chatType,
    channelRouteDedupeKey(notice.target.deliveryContext),
    gatewayOwnerKey(notice.resolveGatewayContext),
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
            const resolveGatewayContext = latest.resolveGatewayContext;
            await withPluginRuntimeGatewayContextResolver(
              resolveGatewayContext,
              async () => {
                const pending = peekSystemEventEntries(latest.sessionKey);
                // A user turn or store replacement can consume the notice before admission.
                const selected = items.filter((item) =>
                  pending.some((event) => event.id === item.occurrence.id),
                );
                if (selected.length > 0) {
                  const target = combineSessionEventTargetsForHost(
                    selected.map((item) => item.target),
                  );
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
                        await withPluginRuntimeGatewayContextResolver(
                          resolveGatewayContext,
                          async () => {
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
                          { inheritRequestScope: false },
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
              { inheritRequestScope: false },
            );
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
  const resolveGatewayContext = getPluginRuntimeGatewayRequestScope()?.resolveGatewayContext;
  const storePath = params.watcherStorePath ?? null;
  // An accepted notice will refill this store's durable backlog when it is acknowledged.
  const enqueue =
    params.queueOnly &&
    peekSystemEventEntries(params.watcherSessionKey).some(
      (event) =>
        event.sessionStorePath === storePath &&
        Boolean(event.contextKey && decodeSessionStateNoticeContextKey(event.contextKey)),
    )
      ? enqueueDeferredSystemEventEntry
      : enqueueSystemEventEntry;
  const occurrence = enqueue(
    sessionStateNoticeText(params.targetSessionKey, params.lastSeenSequence),
    {
      sessionKey: params.watcherSessionKey,
      sessionStorePath: storePath,
      contextKey: `${SESSION_STATE_CONTEXT_PREFIX}${Buffer.from(params.targetSessionKey, "utf8").toString("hex")}`,
      ...(params.queueOnly ? { replace: true } : {}),
    },
  );
  // Ambient group and nested-session notices remain context for the next ordinary turn.
  if (!occurrence || params.queueOnly || isSubagentSessionKey(params.watcherSessionKey)) {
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
          resolveGatewayContext,
        });
      }
      return undefined;
    })
    .catch((error: unknown) => log.warn(`Session state notice was not admitted: ${String(error)}`));
}
