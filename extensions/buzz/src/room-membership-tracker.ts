import type { Event, Filter, Relay } from "nostr-tools";
import { createAsyncLock } from "openclaw/plugin-sdk/async-lock-runtime";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import { isNewerBuzzRevision } from "./event-order.js";
import { BUZZ_INBOUND_MESSAGE_KINDS, isBuzzInboundMessageKind } from "./message-event.js";
import {
  BuzzRelayRateLimitError,
  BuzzRelaySubscriptionError,
  BuzzRelayTimeoutError,
  buzzRelayCloseError,
  openBuzzRelaySubscription,
  queryBuzzRelaySnapshot,
} from "./relay-subscription.js";
import {
  BUZZ_RECOVERY_LOOKBACK_SECONDS,
  BUZZ_REPLAY_DISPATCH_MAX_PENDING,
  type BuzzReplayDispatchReservation,
} from "./replay-dispatch.js";
import {
  BUZZ_MEMBER_ADDED_NOTIFICATION_KIND,
  type BuzzRoomMembershipNotification,
} from "./room-membership-notification.js";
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

export class BuzzRoomArchivedError extends Error {}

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
    signal: AbortSignal,
    reservation?: BuzzReplayDispatchReservation,
  ) => void;
  onFatalError?: (error: Error) => void;
  onHistoryError?: (error: Error) => void;
  onRoomUnavailable?: (error: Error) => void;
  onMembershipsChanged?: (memberships: ReadonlyMap<string, BuzzRoomMembership>) => void;
  onDirectoryError?: (error: Error) => void;
  onRoomMetadataChanged?: (channelId: string, signal?: AbortSignal) => Promise<void>;
  signal: AbortSignal;
}) {
  type ExpectedMembership = { present: boolean; createdAt: number; restored: boolean };
  type RefreshState = {
    generation: number;
    lastAttemptedGeneration: number;
    promise: Promise<void>;
  };
  type RestoringRoom = {
    phase: "confirming" | "replaying";
    initial: BuzzRoomMembership;
    changes: Map<string, ExpectedMembership>;
    generation: number;
    since: number;
    until?: number;
  };
  type RecoveryRange = { since?: number; until?: number };

  type Room = {
    channelId: string;
    controller: AbortController;
    signal: AbortSignal;
    close?: () => void;
    restoring?: RestoringRoom;
    historyPage?: { count: number; oldest: number };
  };
  const rooms = new Map<string, Room>();
  const trackRoom = (channelId: string): Room => {
    const controller = new AbortController();
    const room = {
      channelId,
      controller,
      signal: AbortSignal.any([params.signal, controller.signal]),
    };
    rooms.set(channelId, room);
    return room;
  };
  const seenEventIds = new Map<string, true>();
  const blockedRooms = new Set<string>();
  const deniedMembers = new Map<string, Set<string>>();
  const pendingMemberships = new Map<string, Map<string, ExpectedMembership>>();
  const refreshes = new Map<Room, RefreshState>();
  const withMembershipQueryLock = createAsyncLock();
  const memberships = await queryBuzzRoomMemberships(params);
  params.signal.throwIfAborted();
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

  const rememberEvent = (eventId: string): boolean => {
    if (seenEventIds.has(eventId)) {
      return false;
    }
    seenEventIds.set(eventId, true);
    pruneMapToMaxSize(seenEventIds, MEMBERSHIP_EVENT_CACHE_MAX_ENTRIES);
    return true;
  };
  const reportSystemEventError = (error: unknown, signal = params.signal) => {
    if (signal.aborted) {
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
  const queryMembership = (
    { channelId, signal }: Room,
    roomLocal = false,
  ): Promise<BuzzRoomMembership | undefined> =>
    withMembershipQueryLock(async () => {
      signal.throwIfAborted();
      return (
        await queryBuzzRoomMemberships({
          relay: params.relay,
          relayPublicKey: params.relayPublicKey,
          channelIds: [channelId],
          roomLocal,
          onTimeout: roomLocal ? undefined : params.onFatalError,
          signal,
        })
      ).get(channelId);
    });

  const confirmedRoster = (
    channelId: string,
    snapshot: BuzzRoomMembership | undefined,
    baseline: BuzzRoomMembership | undefined,
  ) => {
    const current = memberships.get(channelId);
    if (!current || !isNewerBuzzRevision(current, snapshot)) {
      return snapshot;
    }
    return baseline && isNewerBuzzRevision(current, baseline) ? current : undefined;
  };

  const reconcileMembership = (membership: BuzzRoomMembership) => {
    const { roomId } = membership;
    const pending = pendingMemberships.get(roomId);
    const denied = deniedMembers.get(roomId);
    for (const [key, expected] of pending ?? []) {
      if (
        membership.members.has(key) !== expected.present ||
        (denied?.has(key) && membership.createdAt < expected.createdAt)
      ) {
        continue;
      }
      pending?.delete(key);
      denied?.delete(key);
    }
    if (!pending?.size) {
      pendingMemberships.delete(roomId);
    }
    if (!denied?.size) {
      deniedMembers.delete(roomId);
    }
    if (!pending?.has(params.botPublicKey)) {
      blockedRooms.delete(roomId);
    }
    replaceMembership(membership);
  };

  const refreshMembership = async (room: Room, state: RefreshState): Promise<void> => {
    const { channelId, signal, restoring } = room;
    const initial = memberships.get(channelId);
    let limit: BuzzRelayRateLimitError | undefined;
    for (const delayMs of MEMBERSHIP_REFRESH_DELAYS_MS) {
      const generation = state.generation;
      state.lastAttemptedGeneration = generation;
      await sleepWithAbort(limit?.retryAfterMs ?? delayMs, signal);
      limit = undefined;
      if (state.generation !== generation) {
        continue;
      }
      let refreshed: BuzzRoomMembership | undefined;
      try {
        refreshed = await queryMembership(room, Boolean(restoring));
        signal.throwIfAborted();
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }
        if (restoring && error instanceof BuzzRelayRateLimitError) {
          limit = error;
        }
      }
      if (state.generation !== generation) {
        continue;
      }
      const baseline = refreshed && restoring?.phase !== "confirming" ? refreshed : initial;
      refreshed = confirmedRoster(channelId, refreshed, baseline);
      if (!refreshed) {
        continue;
      }
      reconcileMembership(refreshed);
      if (!pendingMemberships.has(channelId)) {
        return;
      }
    }
    if (state.generation !== state.lastAttemptedGeneration) {
      return;
    }
    const pending = pendingMemberships.get(channelId);
    const botPending = pending?.has(params.botPublicKey);
    if (restoring?.phase === "confirming" && (limit || botPending)) {
      stopRestoration(channelId, limit);
      return;
    }
    const denied = deniedMembers.get(channelId);
    if (
      pending &&
      !botPending &&
      [...pending].every(([key, change]) => change.restored && denied?.has(key))
    ) {
      params.onHistoryError?.(
        new Error(
          `Buzz room ${channelId} still has unconfirmed membership changes after restoration`,
        ),
      );
      return;
    }
    blockedRooms.add(channelId);
    throw new Error(`Could not refresh Buzz room membership for ${channelId}`);
  };

  const refreshMembershipOnce = (room: Room): Promise<void> => {
    const current = refreshes.get(room);
    if (current) {
      current.generation += 1;
      return current.promise;
    }
    const state = {
      generation: 1,
      lastAttemptedGeneration: 0,
      promise: Promise.resolve(),
    } satisfies RefreshState;
    state.promise = refreshMembership(room, state).finally(() => {
      refreshes.delete(room);
      if (state.generation !== state.lastAttemptedGeneration) {
        resumePendingRefresh(room);
      }
    });
    refreshes.set(room, state);
    return state.promise;
  };

  const resumePendingRefresh = (room: Room) => {
    if (pendingMemberships.has(room.channelId) && !room.signal.aborted) {
      void refreshMembershipOnce(room).catch((error: unknown) =>
        reportSystemEventError(error, room.signal),
      );
    }
  };

  const reportDirectoryError = (error: unknown) => {
    if (!params.signal.aborted) {
      params.onDirectoryError?.(
        error instanceof Error
          ? error
          : new Error("Buzz room directory refresh failed", { cause: error }),
      );
    }
  };

  const handleSystemEvent = (room: Room, event: Event): Promise<void> | undefined => {
    const { channelId, restoring } = room;
    const confirming = restoring?.phase === "confirming";
    const seen = !rememberEvent(event.id);
    if (seen && !(confirming && event.kind === BUZZ_ROOM_SYSTEM_KIND)) {
      return undefined;
    }
    if (event.kind === BUZZ_ROOM_METADATA_EDIT_KIND) {
      return refreshRoomMetadata(channelId, room);
    }
    const membership = memberships.get(channelId);
    if (!membership) {
      return undefined;
    }
    const change = parseBuzzRoomMembershipChangeEvent(event, membership);
    if (!change) {
      return undefined;
    }
    const pending = pendingMemberships.get(channelId) ?? new Map<string, ExpectedMembership>();
    const present = change.type === "member_joined";
    if (confirming) {
      const previous = restoring.changes.get(change.targetPublicKey);
      if (
        previous &&
        (event.created_at < previous.createdAt ||
          (event.created_at === previous.createdAt && present))
      ) {
        return undefined;
      }
    }
    const expected = { present, createdAt: event.created_at, restored: confirming };
    if (restoring) {
      restoring.changes.set(change.targetPublicKey, expected);
      if (seen) {
        return undefined;
      }
      restoring.generation += 1;
    }
    pending.set(change.targetPublicKey, expected);
    pendingMemberships.set(channelId, pending);
    if (!present || confirming) {
      const denied = deniedMembers.get(channelId) ?? new Set<string>();
      denied.add(change.targetPublicKey);
      deniedMembers.set(channelId, denied);
    }
    if (change.targetPublicKey === params.botPublicKey) {
      blockedRooms.add(channelId);
    }
    params.onMembershipsChanged?.(effectiveMemberships());
    return confirming && !refreshes.has(room) ? undefined : refreshMembershipOnce(room);
  };
  const handleRoomEvent = (
    room: Room,
    event: Event,
    reservation?: BuzzReplayDispatchReservation,
  ) => {
    if (
      room.signal.aborted ||
      (event.kind !== BUZZ_ROOM_MEMBERSHIP_KIND &&
        event.tags
          .find((tag) => tag[0] === "h")?.[1]
          ?.trim()
          .toLowerCase() !== room.channelId)
    ) {
      return;
    }
    const { restoring } = room;
    if (restoring && isBuzzInboundMessageKind(event.kind)) {
      if (restoring.phase !== "replaying") {
        restoring.until = Math.max(restoring.until ?? event.created_at, event.created_at);
        return;
      }
      const change = reservation && restoring.changes.get(event.pubkey);
      if (change && (!change.present || event.created_at < change.createdAt)) {
        rememberEvent(event.id);
        return;
      }
    }
    if (event.kind === BUZZ_ROOM_MEMBERSHIP_KIND) {
      const membership = parseBuzzRoomMembershipEvent(event, params.relayPublicKey);
      if (
        membership?.roomId === room.channelId &&
        memberships.has(membership.roomId) &&
        isNewerBuzzRevision(membership, memberships.get(membership.roomId))
      ) {
        try {
          if (
            (!restoring || restoring.phase === "replaying") &&
            !refreshes.has(room) &&
            pendingMemberships.has(room.channelId)
          ) {
            reconcileMembership(membership);
          } else {
            replaceMembership(membership);
          }
        } catch (error) {
          reportSystemEventError(error);
        }
      }
      return;
    }
    if (isBuzzInboundMessageKind(event.kind)) {
      if (!seenEventIds.has(event.id)) {
        params.onMessageEvent(event, isMember, room.signal, reservation);
      }
      return;
    }
    void handleSystemEvent(room, event)?.catch((error: unknown) =>
      reportSystemEventError(error, room.signal),
    );
  };

  const initialRooms: Room[] = [];
  for (const channelId of params.channelIds) {
    const room = trackRoom(channelId);
    if (memberships.get(channelId)?.roles.get(params.botPublicKey) !== "bot") {
      params.onRoomUnavailable?.(
        new Error(`Buzz bot does not have the Bot role in configured room ${channelId}`),
      );
    } else {
      initialRooms.push(room);
    }
  }
  if (params.channelIds.length > 0 && initialRooms.length === 0) {
    throw new Error(
      `Buzz bot does not have the Bot role in any configured room: ${params.channelIds.join(", ")}`,
    );
  }

  const opening = new Map<string, Promise<void>>();
  const subscribeRoom = (room: Room): Promise<void> => {
    const { channelId, signal } = room;
    signal.throwIfAborted();
    const ready = new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        params.signal.removeEventListener("abort", onAbort);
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
      let subscription: ReturnType<typeof openBuzzRelaySubscription> | undefined;
      const onAbort = () => finish(params.signal.reason);
      const timeout = setTimeout(() => {
        if (signal.aborted) {
          finish();
          if (subscription && !subscription.closed) {
            subscription.close("Buzz room archived");
          }
          return;
        }
        const error = new BuzzRelayTimeoutError(
          `Timed out loading Buzz room membership changes for ${channelId}`,
        );
        finish(error);
        if (!room.restoring) {
          reportSystemEventError(error);
        }
      }, MEMBERSHIP_READY_TIMEOUT_MS);
      params.signal.addEventListener("abort", onAbort, { once: true });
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
          since: room.restoring?.since ?? params.messageSince(channelId),
          limit: params.messageLimit,
        },
      ];
      try {
        subscription = openBuzzRelaySubscription(
          params.relay,
          filters,
          {
            onevent: (event) => {
              if (signal.aborted) {
                return;
              }
              if (!settled && isBuzzInboundMessageKind(event.kind)) {
                const page = room.historyPage;
                if (page) {
                  page.count += 1;
                  page.oldest = Math.min(page.oldest, event.created_at);
                } else {
                  room.historyPage = { count: 1, oldest: event.created_at };
                }
              }
              handleRoomEvent(room, event);
            },
            oneose: () => {
              finish();
              if (signal.aborted) {
                room.close?.();
              }
            },
            onclose: (reason) => {
              const error = buzzRelayCloseError(
                `Buzz membership subscription closed for ${channelId}: ${reason}`,
                reason,
              );
              if (!settled) {
                finish(signal.aborted ? undefined : error);
              } else if (
                reason !== "shutdown" &&
                reason !== "relay connection closed by us" &&
                !signal.aborted
              ) {
                if (room.restoring) {
                  stopRestoration(channelId, error);
                } else {
                  reportSystemEventError(error);
                }
              }
            },
          },
          filters.map((filter) => Object.assign({}, filter, { "#h": [channelId] })),
        );
        room.close = () => {
          if (settled && subscription && !subscription.closed) {
            subscription.close("Buzz room archived");
          }
        };
      } catch (error) {
        finish(error);
      }
    });
    opening.set(channelId, ready);
    return ready.finally(() => opening.delete(channelId));
  };

  const start = async () => {
    const subscriptions: Promise<void>[] = [];
    try {
      for (const room of initialRooms) {
        subscriptions.push(subscribeRoom(room));
      }
      await Promise.all(subscriptions);
    } catch (error) {
      params.relay.close();
      await Promise.allSettled(subscriptions);
      throw error;
    }
  };

  const historyTails = new Map<string, Promise<void>>();
  const catchUpHistory = async (targets: Room[], recovery?: RecoveryRange): Promise<void> => {
    await Promise.all(
      targets.map((room) => {
        const { channelId, signal } = room;
        const task = (historyTails.get(channelId) ?? Promise.resolve())
          .then(async () => {
            for (let attempt = 0; ; attempt++) {
              try {
                const page = room.historyPage;
                const until = recovery?.until ?? page?.oldest;
                if (signal.aborted) {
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
                      signal,
                      timeoutMessage: `Timed out loading Buzz room history for ${channelId}`,
                      abortMessage: "Buzz room history query aborted",
                      failureMessage: "Buzz room history query failed",
                      closeReason: HISTORY_PAGE_COMPLETE_REASON,
                      onTimeout: room.restoring ? undefined : params.onFatalError,
                      closeRelayOnTimeout: !room.restoring,
                      closeSubscriptionOnTimeout: Boolean(room.restoring),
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
                    if (signal.aborted) {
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
                          handleRoomEvent(room, event, reservation);
                        }
                      } finally {
                        reservation.release();
                      }
                      return historyPage.overLimit ? "timestamp-over-limit" : "complete";
                    }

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
                    if (signal.aborted) {
                      return "aborted";
                    }
                    const reservation = await params.reserveDispatchCapacity(limit);
                    if (!reservation) {
                      return "aborted";
                    }
                    let historyPage: BuzzRoomHistoryPage;
                    try {
                      if (signal.aborted) {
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
                        handleRoomEvent(room, event, reservation);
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
                if (!(error instanceof BuzzRelayRateLimitError) || attempt >= 3 || signal.aborted) {
                  throw error;
                }
                await sleepWithAbort(error.retryAfterMs, signal);
              }
            }
          })
          .catch((error: unknown) => {
            if (signal.aborted) {
              return;
            }
            if (error instanceof BuzzRelayRateLimitError) {
              params.onHistoryError?.(error);
            } else if (room.restoring && error instanceof BuzzRelaySubscriptionError) {
              stopRestoration(channelId, error);
            } else {
              reportSystemEventError(error);
            }
          });
        historyTails.set(channelId, task);
        return task;
      }),
    );
  };

  const retireRoom = (room: Room, reason: Error) => {
    const { channelId } = room;
    rooms.delete(channelId);
    room.controller.abort(reason);
    room.close?.();
    blockedRooms.add(channelId);
    params.onMembershipsChanged?.(effectiveMemberships());
  };

  const stopRestoration = (channelId: string, cause?: Error) => {
    const room = rooms.get(channelId);
    if (!room && !cause) {
      return;
    }
    const error = new Error(
      cause instanceof BuzzRelayRateLimitError
        ? `Rate limit persisted while restoring Buzz room ${channelId}`
        : (cause?.message ?? `Could not confirm a current Buzz roster for room ${channelId}`),
      { cause },
    );
    if (room?.restoring) {
      retireRoom(room, error);
      trackRoom(channelId);
    }
    params.onRoomUnavailable?.(error);
  };

  const waitForRetry = async (
    channelId: string,
    attempt: number,
    limit?: BuzzRelayRateLimitError,
  ) => {
    const delayMs = MEMBERSHIP_REFRESH_DELAYS_MS[attempt];
    if (delayMs !== undefined) {
      const signal = rooms.get(channelId)?.signal ?? params.signal;
      await sleepWithAbort(limit?.retryAfterMs ?? delayMs, signal);
      return true;
    }
    stopRestoration(channelId, limit);
    return false;
  };

  type Restoration = { generation: number; promise: Promise<void> };
  const restorations = new Map<Room, Restoration>();
  const restoreRoom = async (room: Room, state: Restoration): Promise<void> => {
    const { channelId, signal } = room;
    const retiring = opening.get(channelId);
    if (retiring) {
      await retiring;
    }
    let attempt = 0;
    while (!signal.aborted) {
      const refresh = refreshes.get(room);
      if (refresh) {
        await refresh.promise;
        signal.throwIfAborted();
      }
      const { restoring } = room;
      const changes = restoring ?? state;
      const generation = changes.generation;
      let refreshed: BuzzRoomMembership | undefined;
      let limit: BuzzRelayRateLimitError | undefined;
      try {
        refreshed = await queryMembership(room, true);
      } catch (error) {
        if (!(error instanceof BuzzRelayRateLimitError)) {
          throw error;
        }
        limit = error;
      }
      signal.throwIfAborted();
      if (refreshes.has(room) || (refreshed && generation !== changes.generation)) {
        continue;
      }
      refreshed = confirmedRoster(channelId, refreshed, restoring?.initial);
      if (!refreshed) {
        if (!(await waitForRetry(channelId, attempt++, limit))) {
          return;
        }
        continue;
      }
      if (restoring) {
        reconcileMembership(refreshed);
        signal.throwIfAborted();
        const pending = pendingMemberships.get(channelId);
        if (pending && [...pending.values()].some((change) => change.present)) {
          await refreshMembershipOnce(room);
          signal.throwIfAborted();
          if (refreshes.has(room)) {
            continue;
          }
        } else {
          resumePendingRefresh(room);
        }
        restoring.phase = "replaying";
        await catchUpHistory([room], { since: restoring.since, until: restoring.until });
        room.restoring = undefined;
        return;
      }
      if (!pendingMemberships.get(channelId)?.has(params.botPublicKey)) {
        blockedRooms.delete(channelId);
      }
      if (refreshed.roles.get(params.botPublicKey) !== "bot") {
        memberships.set(channelId, refreshed);
        params.onMembershipsChanged?.(effectiveMemberships());
        return;
      }
      replaceMembership(refreshed);
      signal.throwIfAborted();
      room.restoring = {
        phase: "confirming",
        initial: refreshed,
        changes: new Map(pendingMemberships.get(channelId)),
        generation: 0,
        since: Math.max(
          params.messageSince(channelId),
          Math.floor(Date.now() / 1000) - BUZZ_RECOVERY_LOOKBACK_SECONDS,
        ),
      };
      for (const change of room.restoring.changes.values()) {
        change.restored = true;
      }
      for (let retry = 0; ; retry++) {
        try {
          await subscribeRoom(room);
          break;
        } catch (error) {
          if (!(error instanceof BuzzRelayRateLimitError) || signal.aborted) {
            throw error;
          }
          if (!(await waitForRetry(channelId, retry, error))) {
            return;
          }
        }
      }
      attempt = 0;
    }
  };

  const requestRestoration = (room: Room) => {
    const existing = restorations.get(room);
    if (existing) {
      existing.generation += 1;
      return;
    }
    const state: Restoration = { generation: 1, promise: Promise.resolve() };
    restorations.set(room, state);
    state.promise = restoreRoom(room, state)
      .catch((error: unknown) => {
        if (room.signal.aborted) {
          return;
        }
        if (error instanceof BuzzRelaySubscriptionError) {
          stopRestoration(room.channelId, error);
        } else {
          reportSystemEventError(error, room.signal);
        }
      })
      .finally(() => restorations.delete(room));
  };
  const metadataRefreshes = new Map<string, Promise<void>>();
  const refreshRoomMetadata = async (channelId: string, room?: Room) => {
    for (let attempt = 0; rooms.get(channelId) === room; attempt++) {
      let limit: BuzzRelayRateLimitError | undefined;
      let timedOut = false;
      try {
        await params.onRoomMetadataChanged?.(channelId, room?.signal);
      } catch (error) {
        if (error instanceof BuzzRelayRateLimitError) {
          limit = error;
        } else if (error instanceof BuzzRelayTimeoutError) {
          timedOut = true;
        } else if (!room?.signal.aborted) {
          reportDirectoryError(error);
        }
      }
      if (params.signal.aborted || rooms.get(channelId) !== room || (room && !limit && !timedOut)) {
        return;
      }
      if (room && attempt >= MEMBERSHIP_REFRESH_DELAYS_MS.length) {
        if (limit) {
          reportDirectoryError(limit);
        }
        return;
      }
      if (!(await waitForRetry(channelId, attempt, limit))) {
        return;
      }
    }
  };

  return {
    start,
    memberships: effectiveMemberships,
    catchUpHistory: () => catchUpHistory(initialRooms),
    recoverHistory: async (channelId: string, range: { since: number; until: number }) => {
      const room = rooms.get(channelId);
      if (room?.close) {
        await catchUpHistory([room], range);
      }
    },
    setArchived: (channelId: string, archived: boolean) => {
      if (params.signal.aborted) {
        return;
      }
      const room = rooms.get(channelId);
      if (!archived) {
        if (!room) {
          requestRestoration(trackRoom(channelId));
        }
        return;
      }
      if (!room) {
        return;
      }
      retireRoom(room, new BuzzRoomArchivedError(`Buzz room ${channelId} archived`));
    },
    handleNotification: (notification: BuzzRoomMembershipNotification) => {
      const { roomId, eventId } = notification;
      if (params.signal.aborted || !rememberEvent(eventId)) {
        return true;
      }
      const room = rooms.get(roomId);
      if (room?.close) {
        return notification.kind === BUZZ_MEMBER_ADDED_NOTIFICATION_KIND;
      }
      if (room) {
        requestRestoration(room);
      } else if (
        notification.kind === BUZZ_MEMBER_ADDED_NOTIFICATION_KIND &&
        !metadataRefreshes.has(roomId)
      ) {
        metadataRefreshes.set(
          roomId,
          refreshRoomMetadata(roomId)
            .catch(reportSystemEventError)
            .finally(() => metadataRefreshes.delete(roomId)),
        );
      }
      return true;
    },
    close: async () => {
      await Promise.allSettled([
        ...metadataRefreshes.values(),
        ...[...restorations.values()].map((state) => state.promise),
        ...[...refreshes.values()].map((state) => state.promise),
        ...historyTails.values(),
      ]);
    },
  };
}
