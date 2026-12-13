import type { Event, Filter, Relay } from "nostr-tools";
import { createAsyncLock } from "openclaw/plugin-sdk/async-lock-runtime";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { isNewerBuzzRevision } from "./event-order.js";
import { BUZZ_INBOUND_MESSAGE_KINDS, isBuzzInboundMessageKind } from "./message-event.js";
import {
  BuzzRelayRateLimitError,
  openBuzzRelaySubscription,
  queryBuzzRelaySnapshot,
} from "./relay-subscription.js";
import {
  BUZZ_REPLAY_DISPATCH_MAX_PENDING,
  type BuzzReplayDispatchReservation,
} from "./replay-dispatch.js";
import type { BuzzRoomMembershipNotification } from "./room-membership-notification.js";
import { queryBuzzRoomMemberships } from "./room-membership-query.js";
import {
  BUZZ_ROOM_SYSTEM_KIND,
  BUZZ_ROOM_MEMBERSHIP_KIND,
  parseBuzzRoomMembershipEvent,
  parseBuzzRoomMembershipChangeEvent,
  type BuzzRoomMembership,
} from "./room-membership.js";

const HISTORY_PAGE_COMPLETE_REASON = "buzz room history page loaded";

type BuzzRoomHistoryCatchUp = "complete" | "aborted" | "timestamp-over-limit";

const MEMBERSHIP_READY_TIMEOUT_MS = 10_000;
const BUZZ_ROOM_METADATA_EDIT_KIND = 9_002;
const MEMBERSHIP_REFRESH_DELAYS_MS = [100, 500, 1_500, 3_000] as const;
const MEMBERSHIP_EVENT_CACHE_MAX_ENTRIES = 10_000;

export async function createBuzzRoomMembershipTracker(params: {
  relay: Relay;
  relayPublicKey: string;
  channelIds: string[];
  botPublicKey: string;
  since: number;
  messageSince: (channelId: string) => number;
  messageLimit: number;
  reserveDispatchCapacity: (slots: number) => Promise<BuzzReplayDispatchReservation | undefined>;
  onMessageEvent: (
    event: Event,
    isMember: (channelId: string, publicKey: string) => boolean,
    reservation?: BuzzReplayDispatchReservation,
  ) => void;
  onFatalError?: (error: Error) => void;
  onHistoryError?: (error: Error) => void;
  onRoomUnavailable?: (error: Error) => void;
  onMembershipsChanged?: (memberships: ReadonlyMap<string, BuzzRoomMembership>) => void;
  onRoomMetadataChanged?: (channelId: string) => void;
  signal?: AbortSignal;
}) {
  type ExpectedMembership = "present" | "absent";
  type RefreshState = {
    generation: number;
    lastAttemptedGeneration: number;
    promise: Promise<void>;
  };
  type RestoringRoom = { historical: boolean; generation: number; until?: number };
  type RecoveryRange = { since?: number; until?: number };

  const historicalRooms = new Set<string>();
  const historyPages = new Map<string, { count: number; oldest: number }>();
  const seenEventIds = new Map<string, true>();
  const blockedRooms = new Set<string>();
  const deniedMembers = new Map<string, Set<string>>();
  const pendingMemberships = new Map<string, Map<string, ExpectedMembership>>();
  const refreshes = new Map<string, RefreshState>();
  const restoringRooms = new Map<string, RestoringRoom>();
  const withMembershipQueryLock = createAsyncLock();
  const memberships = await queryBuzzRoomMemberships(params);
  params.signal?.throwIfAborted();
  const effectiveMemberships = (): ReadonlyMap<string, BuzzRoomMembership> => {
    if (blockedRooms.size === 0 && deniedMembers.size === 0) {
      return memberships;
    }
    const effective = new Map<string, BuzzRoomMembership>();
    for (const [channelId, membership] of memberships) {
      if (blockedRooms.has(channelId)) {
        continue;
      }
      const denied = deniedMembers.get(channelId);
      if (!denied || denied.size === 0) {
        effective.set(channelId, membership);
        continue;
      }
      effective.set(channelId, {
        ...membership,
        members: new Set([...membership.members].filter((publicKey) => !denied.has(publicKey))),
        roles: new Map([...membership.roles].filter(([publicKey]) => !denied.has(publicKey))),
      });
    }
    return effective;
  };
  const isMember = (channelId: string, publicKey: string) =>
    !blockedRooms.has(channelId) &&
    !deniedMembers.get(channelId)?.has(publicKey.trim().toLowerCase()) &&
    memberships.get(channelId)?.members.has(publicKey.trim().toLowerCase()) === true;

  const markSystemEventSeen = (eventId: string): boolean => {
    if (seenEventIds.has(eventId)) {
      return false;
    }
    seenEventIds.set(eventId, true);
    pruneMapToMaxSize(seenEventIds, MEMBERSHIP_EVENT_CACHE_MAX_ENTRIES);
    return true;
  };
  const reportSystemEventError = (error: unknown) => {
    if (params.signal?.aborted) {
      return;
    }
    params.onFatalError?.(error instanceof Error ? error : new Error(String(error)));
    params.relay.close();
  };
  const replaceMembership = (membership: BuzzRoomMembership) => {
    if (
      membership.roles.get(params.botPublicKey) !== "bot" ||
      !membership.members.has(params.botPublicKey)
    ) {
      blockedRooms.add(membership.roomId);
      throw new Error(`Buzz bot no longer has the Bot role in room ${membership.roomId}`);
    }
    memberships.set(membership.roomId, membership);
    params.onMembershipsChanged?.(effectiveMemberships());
  };
  const queryMembership = (channelId: string): Promise<BuzzRoomMembership | undefined> =>
    withMembershipQueryLock(async () => {
      params.signal?.throwIfAborted();
      return (
        await queryBuzzRoomMemberships({
          relay: params.relay,
          relayPublicKey: params.relayPublicKey,
          channelIds: [channelId],
          signal: params.signal,
        })
      ).get(channelId);
    });

  const refreshMembership = async (channelId: string, state: RefreshState): Promise<void> => {
    for (const delayMs of MEMBERSHIP_REFRESH_DELAYS_MS) {
      const generation = state.generation;
      state.lastAttemptedGeneration = generation;
      await sleepWithAbort(delayMs, params.signal);
      if (state.generation !== generation) {
        continue;
      }
      let refreshed: BuzzRoomMembership | undefined;
      try {
        refreshed = await queryMembership(channelId);
        params.signal?.throwIfAborted();
      } catch (error) {
        if (params.signal?.aborted) {
          throw error;
        }
        continue;
      }
      if (state.generation !== generation || !refreshed) {
        continue;
      }
      // A live roster may have advanced while this query was in flight.
      const current = memberships.get(channelId);
      if (current && isNewerBuzzRevision(current, refreshed)) {
        refreshed = current;
      }
      const pending = pendingMemberships.get(channelId);
      const pendingMatches =
        !pending ||
        [...pending].every(
          ([publicKey, expected]) => refreshed.members.has(publicKey) === (expected === "present"),
        );
      if (!pendingMatches) {
        continue;
      }
      pendingMemberships.delete(channelId);
      deniedMembers.delete(channelId);
      blockedRooms.delete(channelId);
      replaceMembership(refreshed);
      return;
    }
    if (state.generation !== state.lastAttemptedGeneration) {
      return;
    }
    blockedRooms.add(channelId);
    throw new Error(`Could not refresh Buzz room membership for ${channelId}`);
  };

  const refreshMembershipOnce = (channelId: string): Promise<void> => {
    const current = refreshes.get(channelId);
    if (current) {
      current.generation += 1;
      return current.promise;
    }
    const state = {
      generation: 1,
      lastAttemptedGeneration: 0,
      promise: Promise.resolve(),
    } satisfies RefreshState;
    state.promise = refreshMembership(channelId, state).finally(() => {
      refreshes.delete(channelId);
      if (
        state.generation !== state.lastAttemptedGeneration &&
        pendingMemberships.has(channelId) &&
        !params.signal?.aborted
      ) {
        void refreshMembershipOnce(channelId).catch(reportSystemEventError);
      }
    });
    refreshes.set(channelId, state);
    return state.promise;
  };

  const handleSystemEvent = (event: Event): Promise<void> | undefined => {
    if (!markSystemEventSeen(event.id)) {
      return undefined;
    }
    const channelId = event.tags
      .find((tag) => tag[0] === "h")?.[1]
      ?.trim()
      .toLowerCase();
    if (!channelId) {
      return undefined;
    }
    if (event.kind === BUZZ_ROOM_METADATA_EDIT_KIND) {
      params.onRoomMetadataChanged?.(channelId);
      return undefined;
    }
    const membership = memberships.get(channelId);
    if (!membership) {
      return undefined;
    }
    const change = parseBuzzRoomMembershipChangeEvent(event, membership);
    if (!change) {
      return undefined;
    }
    const restoring = restoringRooms.get(channelId);
    if (restoring?.historical) {
      // The post-EOSE snapshot reconciles history without treating reverse-order changes as current.
      return undefined;
    }
    if (restoring) {
      restoring.generation += 1;
    }
    // System events invalidate membership; the relay-signed roster decides the
    // final state. Removals deny immediately, while joins wait for confirmation.
    const expected = change.type === "member_joined" ? "present" : "absent";
    const pending = pendingMemberships.get(channelId) ?? new Map<string, ExpectedMembership>();
    pending.set(change.targetPublicKey, expected);
    pendingMemberships.set(channelId, pending);
    if (expected === "absent") {
      const denied = deniedMembers.get(channelId) ?? new Set<string>();
      denied.add(change.targetPublicKey);
      deniedMembers.set(channelId, denied);
    }
    if (change.targetPublicKey === params.botPublicKey) {
      blockedRooms.add(channelId);
    }
    params.onMembershipsChanged?.(effectiveMemberships());
    return refreshMembershipOnce(channelId);
  };
  const handleRoomEvent = (event: Event, reservation?: BuzzReplayDispatchReservation) => {
    if (params.signal?.aborted) {
      return;
    }
    const channelId = event.tags.find((tag) => tag[0] === "h")?.[1];
    const restoring = channelId ? restoringRooms.get(channelId) : undefined;
    if (restoring && isBuzzInboundMessageKind(event.kind)) {
      // Re-query this bounded range after roster reconciliation; do not commit it to replay yet.
      restoring.until = Math.max(restoring.until ?? event.created_at, event.created_at);
      return;
    }
    if (event.kind === BUZZ_ROOM_MEMBERSHIP_KIND) {
      const membership = parseBuzzRoomMembershipEvent(event, params.relayPublicKey);
      if (
        membership &&
        memberships.has(membership.roomId) &&
        isNewerBuzzRevision(membership, memberships.get(membership.roomId))
      ) {
        try {
          replaceMembership(membership);
        } catch (error) {
          reportSystemEventError(error);
        }
      }
      return;
    }
    if (isBuzzInboundMessageKind(event.kind)) {
      params.onMessageEvent(event, isMember, reservation);
      return;
    }
    void handleSystemEvent(event)?.catch(reportSystemEventError);
  };

  const skippedRooms = new Set<string>();
  const initialRoomIds: string[] = [];
  for (const channelId of params.channelIds) {
    if (memberships.get(channelId)?.roles.get(params.botPublicKey) !== "bot") {
      skippedRooms.add(channelId);
      params.onRoomUnavailable?.(
        new Error(`Buzz bot does not have the Bot role in configured room ${channelId}`),
      );
    } else {
      initialRoomIds.push(channelId);
    }
  }
  if (params.channelIds.length > 0 && initialRoomIds.length === 0) {
    throw new Error(
      `Buzz bot does not have the Bot role in any configured room: ${params.channelIds.join(", ")}`,
    );
  }

  const subscribeRoom = (channelId: string): Promise<void> => {
    params.signal?.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        params.signal?.removeEventListener("abort", onAbort);
        if (error === undefined) {
          resolve();
        } else {
          reject(
            error instanceof Error
              ? error
              : new Error("Buzz room membership loading failed", { cause: error }),
          );
        }
      };
      const onAbort = () =>
        finish(params.signal?.reason ?? new Error("Buzz membership loading aborted"));
      const timeout = setTimeout(() => {
        finish(new Error(`Timed out loading Buzz room membership changes for ${channelId}`));
        params.relay.close();
      }, MEMBERSHIP_READY_TIMEOUT_MS);
      params.signal?.addEventListener("abort", onAbort, { once: true });
      // System changes precede message history so revoked senders cannot enter the queue.
      const filters: Filter[] = [
        {
          kinds: [BUZZ_ROOM_SYSTEM_KIND, BUZZ_ROOM_METADATA_EDIT_KIND],
          "#h": [channelId],
          since: params.since,
        },
        {
          kinds: [BUZZ_ROOM_MEMBERSHIP_KIND],
          authors: [params.relayPublicKey],
          "#d": [channelId],
          limit: 1,
        },
        {
          kinds: [...BUZZ_INBOUND_MESSAGE_KINDS],
          "#h": [channelId],
          since: params.messageSince(channelId),
          limit: params.messageLimit,
        },
      ];
      try {
        openBuzzRelaySubscription(
          params.relay,
          filters,
          {
            onevent: (event) => {
              if (params.signal?.aborted) {
                return;
              }
              if (!historicalRooms.has(channelId) && isBuzzInboundMessageKind(event.kind)) {
                const page = historyPages.get(channelId);
                if (page) {
                  page.count += 1;
                  page.oldest = Math.min(page.oldest, event.created_at);
                } else {
                  historyPages.set(channelId, { count: 1, oldest: event.created_at });
                }
              }
              handleRoomEvent(event);
            },
            oneose: () => {
              historicalRooms.add(channelId);
              const restoring = restoringRooms.get(channelId);
              if (restoring) {
                restoring.historical = false;
              }
              finish();
            },
            onclose: (reason) => {
              const error = new Error(
                `Buzz membership subscription closed for ${channelId}: ${reason}`,
              );
              if (!historicalRooms.has(channelId)) {
                finish(error);
              } else if (
                reason !== "shutdown" &&
                reason !== "relay connection closed by us" &&
                !params.signal?.aborted
              ) {
                reportSystemEventError(error);
              }
            },
          },
          // Buzz routes on #h while signed rosters retain #d for client validation.
          filters.map((filter) => Object.assign({}, filter, { "#h": [channelId] })),
        );
      } catch (error) {
        finish(error);
      }
    });
  };

  // Initial readiness has a fixed denominator; later grants own their own EOSE waiter.
  const initialSubscriptions: Promise<void>[] = [];
  try {
    for (const channelId of initialRoomIds) {
      initialSubscriptions.push(subscribeRoom(channelId));
    }
    await Promise.all(initialSubscriptions);
  } catch (error) {
    params.relay.close();
    await Promise.allSettled(initialSubscriptions);
    throw error;
  }

  const historyTails = new Map<string, Promise<void>>();
  const catchUpHistory = async (channelIds: string[], recovery?: RecoveryRange): Promise<void> => {
    await Promise.all(
      channelIds.map((channelId) => {
        const task = (historyTails.get(channelId) ?? Promise.resolve())
          .then(async () => {
            for (let attempt = 0; ; attempt++) {
              try {
                const page = historyPages.get(channelId);
                const until = recovery?.until ?? page?.oldest;
                if (params.signal?.aborted) {
                  return;
                }
                if (
                  until === undefined ||
                  (recovery?.until === undefined && page && page.count < params.messageLimit)
                ) {
                  return;
                }
                const since = Math.max(params.messageSince(channelId), recovery?.since ?? 0);
                const limit = params.messageLimit;
                const outcome = await (async (): Promise<BuzzRoomHistoryCatchUp> => {
                  async function queryBuzzRoomHistoryPage(range: {
                    since: number;
                    until: number;
                    requestLimit?: number;
                    maxEvents: number;
                    skipEventIds?: ReadonlySet<string>;
                  }) {
                    const events: Event[] = [];
                    let overLimit = false;
                    return await queryBuzzRelaySnapshot({
                      relay: params.relay,
                      filters: [
                        {
                          kinds: [...BUZZ_INBOUND_MESSAGE_KINDS],
                          "#h": [channelId],
                          since: range.since,
                          until: range.until,
                          ...(range.requestLimit === undefined
                            ? {}
                            : { limit: range.requestLimit }),
                        },
                      ],
                      signal: params.signal,
                      timeoutMessage: `Timed out loading Buzz room history for ${channelId}`,
                      abortMessage: "Buzz room history query aborted",
                      failureMessage: "Buzz room history query failed",
                      closeReason: HISTORY_PAGE_COMPLETE_REASON,
                      closeMessage: (reason) =>
                        `Buzz room history query closed for ${channelId}: ${reason}`,
                      onEvent: (event) => {
                        if (range.skipEventIds?.has(event.id)) {
                          return;
                        }
                        if (events.length < range.maxEvents) {
                          events.push(event);
                        } else {
                          overLimit = true;
                        }
                      },
                      result: () => ({ events, overLimit }),
                    });
                  }

                  type BuzzRoomHistoryPage = Awaited<ReturnType<typeof queryBuzzRoomHistoryPage>>;

                  async function drainBuzzRoomHistoryRange(range: {
                    since: number;
                    until: number;
                    skipEventIds: ReadonlySet<string>;
                  }): Promise<BuzzRoomHistoryCatchUp> {
                    if (params.signal?.aborted) {
                      return "aborted";
                    }
                    const historyPage = await queryBuzzRoomHistoryPage({
                      since: range.since,
                      until: range.until,
                      maxEvents: BUZZ_REPLAY_DISPATCH_MAX_PENDING,
                      skipEventIds: range.skipEventIds,
                    });
                    if (!historyPage.overLimit || range.since === range.until) {
                      if (historyPage.events.length === 0) {
                        return "complete";
                      }
                      const reservation = await params.reserveDispatchCapacity(
                        historyPage.events.length,
                      );
                      if (!reservation) {
                        return "aborted";
                      }
                      try {
                        for (const event of historyPage.events) {
                          handleRoomEvent(event, reservation);
                        }
                      } finally {
                        reservation.release();
                      }
                      return historyPage.overLimit ? "timestamp-over-limit" : "complete";
                    }

                    // NIP-01 has only a second-resolution time cursor. Split an overfull range
                    // until every query fits; only a single overfull second is irreducible.
                    const midpoint = Math.floor((range.since + range.until) / 2);
                    const newer = await drainBuzzRoomHistoryRange({
                      ...range,
                      since: midpoint + 1,
                    });
                    if (newer !== "complete") {
                      return newer;
                    }
                    return await drainBuzzRoomHistoryRange({
                      ...range,
                      until: midpoint,
                    });
                  }

                  let historyUntil = until;
                  while (true) {
                    if (params.signal?.aborted) {
                      return "aborted";
                    }
                    const reservation = await params.reserveDispatchCapacity(limit);
                    if (!reservation) {
                      return "aborted";
                    }
                    let historyPage: BuzzRoomHistoryPage;
                    try {
                      if (params.signal?.aborted) {
                        return "aborted";
                      }
                      historyPage = await queryBuzzRoomHistoryPage({
                        since,
                        until: historyUntil,
                        requestLimit: limit,
                        maxEvents: limit,
                      });
                      if (historyPage.events.length === 0) {
                        return "complete";
                      }
                      for (const event of historyPage.events) {
                        handleRoomEvent(event, reservation);
                      }
                    } finally {
                      reservation.release();
                    }
                    let oldest = historyUntil;
                    for (const event of historyPage.events) {
                      oldest = Math.min(oldest, event.created_at);
                    }
                    const skipEventIds = new Set(historyPage.events.map((event) => event.id));
                    if (historyPage.overLimit) {
                      return await drainBuzzRoomHistoryRange({
                        since,
                        until: historyUntil,
                        skipEventIds,
                      });
                    }
                    if (historyPage.events.length < limit) {
                      return "complete";
                    }
                    if (oldest >= historyUntil) {
                      const historyOutcome = await drainBuzzRoomHistoryRange({
                        since: historyUntil,
                        until: historyUntil,
                        skipEventIds,
                      });
                      if (historyOutcome !== "complete") {
                        return historyOutcome;
                      }
                      if (historyUntil <= since) {
                        return "complete";
                      }
                      historyUntil -= 1;
                      continue;
                    }
                    historyUntil = oldest;
                  }
                })();
                if (outcome === "timestamp-over-limit") {
                  params.onHistoryError?.(
                    new Error(
                      `Buzz room ${channelId} kept more than ${BUZZ_REPLAY_DISPATCH_MAX_PENDING} additional messages at one timestamp; older history was not recovered`,
                    ),
                  );
                }
                return;
              } catch (error) {
                if (
                  !(error instanceof BuzzRelayRateLimitError) ||
                  attempt >= 3 ||
                  params.signal?.aborted
                ) {
                  throw error;
                }
                // Reservation and query permits have settled before this room waits.
                await sleepWithAbort(error.retryAfterMs, params.signal);
              }
            }
          })
          .catch((error: unknown) => {
            if (error instanceof BuzzRelayRateLimitError) {
              params.onHistoryError?.(error);
            } else {
              reportSystemEventError(error);
            }
          });
        historyTails.set(channelId, task);
        return task;
      }),
    );
  };

  type Restoration = { generation: number; promise: Promise<void> };
  const restorations = new Map<string, Restoration>();
  const restoreRoom = async (channelId: string, state: Restoration): Promise<void> => {
    while (!params.signal?.aborted) {
      const generation = state.generation;
      let refreshed = await queryMembership(channelId);
      params.signal?.throwIfAborted();
      if (generation !== state.generation) {
        continue;
      }
      const current = memberships.get(channelId);
      if (current && (!refreshed || isNewerBuzzRevision(current, refreshed))) {
        refreshed = current;
      }
      if (!refreshed) {
        return;
      }
      if (refreshed.roles.get(params.botPublicKey) !== "bot") {
        memberships.set(channelId, refreshed);
        params.onMembershipsChanged?.(effectiveMemberships());
        return;
      }
      replaceMembership(refreshed);
      params.signal?.throwIfAborted();
      // Once subscribed, even a pre-EOSE downgrade must revoke the account generation.
      skippedRooms.delete(channelId);
      const restoring: RestoringRoom = { historical: true, generation: 0 };
      restoringRooms.set(channelId, restoring);
      await subscribeRoom(channelId);
      while (!params.signal?.aborted) {
        // Live invalidations keep their existing bounded refresh and immediate sender denial.
        const refresh = refreshes.get(channelId);
        if (refresh) {
          await refresh.promise;
        }
        params.signal?.throwIfAborted();
        const reconciliationGeneration = restoring.generation;
        let confirmed = await queryMembership(channelId);
        params.signal?.throwIfAborted();
        if (reconciliationGeneration !== restoring.generation || refreshes.has(channelId)) {
          continue;
        }
        const latest = memberships.get(channelId);
        if (latest && confirmed && isNewerBuzzRevision(latest, confirmed)) {
          confirmed = latest;
        }
        if (!confirmed) {
          throw new Error(`Buzz room membership missing after restoration for ${channelId}`);
        }
        replaceMembership(confirmed);
        params.signal?.throwIfAborted();
        restoringRooms.delete(channelId);
        await catchUpHistory([channelId], { until: restoring.until });
        return;
      }
      return;
    }
  };

  return {
    memberships: effectiveMemberships,
    catchUpHistory: () => catchUpHistory(initialRoomIds),
    recoverHistory: (channelId: string, range: { since: number; until: number }) =>
      catchUpHistory([channelId], range),
    handleNotification: (notification: BuzzRoomMembershipNotification) => {
      if (params.signal?.aborted || seenEventIds.has(notification.eventId)) {
        return true;
      }
      if (!skippedRooms.has(notification.roomId)) {
        return false;
      }
      markSystemEventSeen(notification.eventId);
      const existing = restorations.get(notification.roomId);
      if (existing) {
        existing.generation += 1;
        return true;
      }
      const state: Restoration = { generation: 1, promise: Promise.resolve() };
      restorations.set(notification.roomId, state);
      state.promise = restoreRoom(notification.roomId, state)
        .catch(reportSystemEventError)
        .finally(() => restorations.delete(notification.roomId));
      return true;
    },
    close: async () => {
      await Promise.allSettled([
        ...[...restorations.values()].map((state) => state.promise),
        ...[...refreshes.values()].map((state) => state.promise),
        ...historyTails.values(),
      ]);
    },
  };
}
