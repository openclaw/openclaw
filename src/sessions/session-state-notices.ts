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

type PendingNotice = {
  sessionKey: string;
  changedSessionKey: string;
  agentId: string;
  target: SessionEventTarget;
  occurrence: SystemEvent;
  resolveGatewayContext?: GatewayContextResolver;
};

type PendingNoticeBatch = {
  items: PendingNotice[];
  canonicalOwner?: GatewayContextResolver;
  resolveGatewayContext?: GatewayContextResolver;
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

function partitionNoticeBatchesByGatewayOwner(
  items: readonly PendingNotice[],
): PendingNoticeBatch[] {
  const batches: PendingNoticeBatch[] = [];
  for (const item of items) {
    const resolver = item.resolveGatewayContext;
    const canonical = resolver
      ? (getCanonicalGatewayContextResolver(resolver) ?? resolver)
      : undefined;
    const current = batches.at(-1);
    if (!current) {
      batches.push({
        items: [item],
        canonicalOwner: canonical,
        resolveGatewayContext: resolver,
      });
      continue;
    }
    if (!current.canonicalOwner || !canonical || current.canonicalOwner === canonical) {
      current.items.push(item);
      if (canonical && resolver) {
        current.canonicalOwner = canonical;
        current.resolveGatewayContext = resolver;
      }
      continue;
    }
    batches.push({
      items: [item],
      canonicalOwner: canonical,
      resolveGatewayContext: resolver,
    });
  }
  return batches;
}

function runWithOptionalGatewayResolver<T>(
  resolveGatewayContext: GatewayContextResolver | undefined,
  run: () => T,
): T {
  return resolveGatewayContext
    ? withPluginRuntimeGatewayContextResolver(resolveGatewayContext, run, {
        inheritRequestScope: false,
      })
    : run();
}

function reportNoticeFailure(error: unknown): void {
  log.warn(`Session state notice was not delivered: ${String(error)}`);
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
            const selected = items.filter((item) =>
              pending.some((event) => event.id === item.occurrence.id),
            );
            if (selected.length === 0) {
              return;
            }
            const batches = partitionNoticeBatchesByGatewayOwner(selected);
            for (const [index, batch] of batches.entries()) {
              const isLastBatch = index === batches.length - 1;
              await runWithOptionalGatewayResolver(batch.resolveGatewayContext, async () => {
                const currentPending =
                  index === 0 ? pending : peekSystemEventEntries(latest.sessionKey);
                const batchSelected =
                  index === 0
                    ? batch.items
                    : batch.items.filter((item) =>
                        currentPending.some((event) => event.id === item.occurrence.id),
                      );
                if (batchSelected.length === 0) {
                  if (isLastBatch) {
                    await lifecycle.onAdopted();
                  }
                  return;
                }
                const target = combineSessionEventTargetsForHost(
                  batchSelected.map((item) => item.target),
                );
                const occurrences = batchSelected.map((item) => item.occurrence);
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
                      await runWithOptionalGatewayResolver(
                        batch.resolveGatewayContext,
                        async () => {
                          if (isLastBatch) {
                            await lifecycle.onAdopted();
                          }
                          await acknowledgeSessionStateNoticesInWorker(
                            latest.sessionKey,
                            batchSelected.map((item) => ({
                              targetSessionKey: item.changedSessionKey,
                              watcherStorePath: item.occurrence.sessionStorePath ?? null,
                            })),
                            enqueueSessionStateNotice,
                            { assertCurrent: () => assertSessionEventTargetCurrent(target) },
                          );
                        },
                      );
                    },
                  },
                );
                const outcome = await receipt.settled;
                if (outcome.status === "failed") {
                  throw new Error(outcome.error ?? "Session state notice failed");
                }
              }).catch(reportNoticeFailure);
            }
          },
        });
      },
      onError: reportNoticeFailure,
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
