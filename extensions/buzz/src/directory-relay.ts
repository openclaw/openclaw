import type { Event, Filter, Relay } from "nostr-tools";
import { chunkItems } from "openclaw/plugin-sdk/text-chunking";
import {
  BUZZ_PROFILE_KIND,
  BUZZ_PROFILE_QUERY_CHUNK_SIZE,
  BUZZ_ROOM_METADATA_KIND,
  type BuzzDirectoryState,
} from "./directory-state.js";
import {
  BuzzRelayRateLimitError,
  openBuzzRelaySubscription,
  queryBuzzRelaySnapshot,
} from "./relay-subscription.js";

const BUZZ_ROOM_QUERY_CHUNK_SIZE = 1_000;
const PROFILE_SUBSCRIPTION_REPLACED_REASON = "directory profile subscription replaced";
const PROFILE_SUBSCRIPTION_FAILED_REASON = "directory profile subscription generation failed";
const DIRECTORY_SHUTDOWN_REASON = "directory shutdown";
const DIRECTORY_QUERY_COMPLETE_REASON = "directory query complete";

type BuzzSubscription = ReturnType<Relay["prepareSubscription"]>;

async function queryBuzzDirectoryBatch(params: {
  relay: Relay;
  filter: Filter;
  onEvent: (event: Event) => void;
  onTimeout?: (error: Error) => void;
  closeSubscriptionOnTimeout?: boolean;
  signal?: AbortSignal;
}): Promise<void> {
  params.signal?.throwIfAborted();
  await queryBuzzRelaySnapshot({
    relay: params.relay,
    filters: [params.filter],
    signal: params.signal,
    timeoutMessage: "Timed out loading Buzz directory snapshot",
    abortMessage: "Buzz directory query aborted",
    failureMessage: "Buzz directory query failed",
    closeReason: DIRECTORY_QUERY_COMPLETE_REASON,
    closeMessage: (reason) => `Buzz directory query closed: ${reason}`,
    onEvent: params.onEvent,
    result: () => {},
    onTimeout: params.onTimeout,
    closeRelayOnTimeout: !params.onTimeout,
    closeSubscriptionOnTimeout: params.closeSubscriptionOnTimeout,
  });
}

export async function queryBuzzDirectoryProfiles(params: {
  relay: Relay;
  state: BuzzDirectoryState;
  publicKeys: string[];
  signal?: AbortSignal;
}): Promise<void> {
  for (const authors of chunkItems(params.publicKeys, BUZZ_PROFILE_QUERY_CHUNK_SIZE)) {
    await queryBuzzDirectoryBatch({
      relay: params.relay,
      filter: {
        kinds: [BUZZ_PROFILE_KIND],
        authors,
        limit: authors.length,
      },
      onEvent: (event) => {
        params.state.applyProfileEvent(event);
      },
      signal: params.signal,
    });
  }
}

export async function queryBuzzDirectoryRooms(params: {
  relay: Relay;
  relayPublicKey: string;
  state: BuzzDirectoryState;
  channelIds: string[];
  onRoomChanged?: (channelId: string) => void;
  onTimeout?: (error: Error) => void;
  closeSubscriptionOnTimeout?: boolean;
  signal?: AbortSignal;
}): Promise<void> {
  for (const roomIds of chunkItems(params.channelIds, BUZZ_ROOM_QUERY_CHUNK_SIZE)) {
    await queryBuzzDirectoryBatch({
      relay: params.relay,
      filter: {
        kinds: [BUZZ_ROOM_METADATA_KIND],
        authors: [params.relayPublicKey],
        "#d": roomIds,
        limit: roomIds.length,
      },
      onEvent: (event) => {
        if (event.pubkey.toLowerCase() !== params.relayPublicKey) {
          return;
        }
        const channelId = params.state.applyRoomEvent(event);
        if (channelId) {
          params.onRoomChanged?.(channelId);
        }
      },
      onTimeout: params.onTimeout,
      closeSubscriptionOnTimeout: params.closeSubscriptionOnTimeout,
      signal: params.signal,
    });
  }
}

export function startBuzzDirectoryRelay(params: {
  relay: Relay;
  relayPublicKey: string;
  state: BuzzDirectoryState;
  signal?: AbortSignal;
  onError?: (error: Error) => void;
  onFatalError?: (error: Error) => void;
  onRoomChanged?: (channelId: string) => void;
}) {
  let closed = false;
  let profileSubscriptions: BuzzSubscription[] = [];
  const pendingRoomIds = new Set<string>();
  let refreshInFlight: Promise<void> | undefined;
  let fatalErrorReported = false;

  const reportError = (error: unknown) => {
    if (closed || params.signal?.aborted) {
      return;
    }
    params.onError?.(
      error instanceof Error ? error : new Error("Buzz directory refresh failed", { cause: error }),
    );
  };
  const reportFatalError = (error: Error) => {
    if (closed || params.signal?.aborted || fatalErrorReported) {
      return;
    }
    fatalErrorReported = true;
    params.onFatalError?.(error);
    params.relay.close();
  };

  const closeProfileSubscriptions = (reason: string, skip?: BuzzSubscription) => {
    const current = profileSubscriptions;
    profileSubscriptions = [];
    for (const subscription of current) {
      if (subscription !== skip && !subscription.closed) {
        subscription.close(reason);
      }
    }
  };

  const replaceProfilePublicKeys = (publicKeys: string[]) => {
    if (closed || params.signal?.aborted) {
      return;
    }
    closeProfileSubscriptions(PROFILE_SUBSCRIPTION_REPLACED_REASON);
    for (const authors of chunkItems(publicKeys, BUZZ_PROFILE_QUERY_CHUNK_SIZE)) {
      const subscription = openBuzzRelaySubscription(
        params.relay,
        [
          {
            kinds: [BUZZ_PROFILE_KIND],
            authors,
            limit: authors.length,
          },
        ],
        {
          onevent: (event) => {
            params.state.applyProfileEvent(event);
          },
          onclose: (reason) => {
            if (
              reason !== PROFILE_SUBSCRIPTION_REPLACED_REASON &&
              reason !== PROFILE_SUBSCRIPTION_FAILED_REASON &&
              reason !== DIRECTORY_SHUTDOWN_REASON &&
              reason !== "relay connection closed by us"
            ) {
              closeProfileSubscriptions(PROFILE_SUBSCRIPTION_FAILED_REASON, subscription);
              reportError(new Error(`Buzz profile subscription closed: ${reason}`));
            }
          },
        },
      );
      profileSubscriptions.push(subscription);
    }
  };

  const refreshRooms = (channelIds: string[]): Promise<void> => {
    if (closed || params.signal?.aborted) {
      return Promise.resolve();
    }
    for (const channelId of channelIds) {
      pendingRoomIds.add(channelId);
    }
    if (refreshInFlight) {
      return refreshInFlight;
    }
    refreshInFlight = (async () => {
      while (pendingRoomIds.size > 0) {
        if (closed || params.signal?.aborted) {
          pendingRoomIds.clear();
          return;
        }
        const nextRoomIds = [...pendingRoomIds];
        pendingRoomIds.clear();
        await queryBuzzDirectoryRooms({
          relay: params.relay,
          relayPublicKey: params.relayPublicKey,
          state: params.state,
          channelIds: nextRoomIds,
          onRoomChanged: params.onRoomChanged,
          onTimeout: reportFatalError,
          signal: params.signal,
        });
      }
    })().finally(() => {
      refreshInFlight = undefined;
    });
    return refreshInFlight;
  };

  const roomRefreshes = new Map<string, Promise<void>>();
  const pendingRoomRefreshes = new Set<string>();
  const roomRefreshSignals = new Map<string, AbortSignal | undefined>();

  const refreshRoom = async (channelId: string, signal?: AbortSignal): Promise<void> => {
    if (closed || params.signal?.aborted || signal?.aborted) {
      return;
    }
    if (refreshInFlight) {
      await refreshInFlight.catch(() => {});
      if (closed || params.signal?.aborted || signal?.aborted) {
        return;
      }
    }
    roomRefreshSignals.set(channelId, signal);
    const existing = roomRefreshes.get(channelId);
    if (existing) {
      pendingRoomRefreshes.add(channelId);
      return existing;
    }
    const pending = (async () => {
      for (;;) {
        pendingRoomRefreshes.delete(channelId);
        const activeSignal = roomRefreshSignals.get(channelId);
        if (closed || params.signal?.aborted || activeSignal?.aborted) {
          return;
        }
        const querySignal =
          params.signal && activeSignal
            ? AbortSignal.any([params.signal, activeSignal])
            : (activeSignal ?? params.signal);
        let timedOut = false;
        try {
          await queryBuzzDirectoryRooms({
            relay: params.relay,
            relayPublicKey: params.relayPublicKey,
            state: params.state,
            channelIds: [channelId],
            onRoomChanged: params.onRoomChanged,
            onTimeout: (error) => {
              timedOut = true;
              reportError(error);
            },
            closeSubscriptionOnTimeout: true,
            signal: querySignal,
          });
        } catch (error) {
          if (
            !(error instanceof BuzzRelayRateLimitError) &&
            pendingRoomRefreshes.has(channelId) &&
            !closed &&
            !params.signal?.aborted &&
            !roomRefreshSignals.get(channelId)?.aborted
          ) {
            if (!timedOut) {
              reportError(error);
            }
            continue;
          }
          throw error;
        }
        if (!pendingRoomRefreshes.has(channelId)) {
          return;
        }
      }
    })().finally(() => {
      if (roomRefreshes.get(channelId) === pending) {
        roomRefreshes.delete(channelId);
        roomRefreshSignals.delete(channelId);
        pendingRoomRefreshes.delete(channelId);
      }
    });
    roomRefreshes.set(channelId, pending);
    return pending;
  };

  return {
    replaceProfilePublicKeys,
    refreshRooms,
    refreshRoom,
    close: () => {
      closed = true;
      closeProfileSubscriptions(DIRECTORY_SHUTDOWN_REASON);
      pendingRoomIds.clear();
    },
  };
}
