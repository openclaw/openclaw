import type { ChannelAccountSnapshot, ChannelId } from "../channels/plugins/types.public.js";

export type ChannelStartFence = {
  state: "paused" | "published" | "failed";
  pendingAccounts?: ReadonlySet<string>;
  snapshot?: {
    listedAccountIds: ReadonlySet<string>;
    accounts: Record<string, ChannelAccountSnapshot>;
    defaultAccountId: string;
    defaultAccount: ChannelAccountSnapshot;
  };
};

export function reloadOwnsStart(fence: ChannelStartFence | undefined, accountId?: string) {
  if (!fence || fence.state === "failed") {
    return false;
  }
  // Before enumeration the whole channel is reserved. A bulk recovery can then
  // enumerate normally and skip only accounts whose replacement is still preparing.
  return (
    !fence.pendingAccounts || (accountId !== undefined && fence.pendingAccounts.has(accountId))
  );
}

export function startChannelAccounts(
  accountIds: readonly string[],
  reloadFence: ChannelStartFence | undefined,
  start: (accountId: string) => Promise<void>,
) {
  if (reloadFence?.state !== "published") {
    return Promise.allSettled(accountIds.map(start));
  }
  const pending = new Set(accountIds);
  reloadFence.pendingAccounts = pending;
  return Promise.allSettled(accountIds.map((id) => start(id).finally(() => pending.delete(id))));
}

/** A settled failure retains diagnostic facts without retaining a reload pause. */
export function pauseChannelStarts(
  channelIds: Iterable<ChannelId>,
  getStore: (channelId: ChannelId) => { startFence?: ChannelStartFence },
  captureSnapshot: (channelId: ChannelId) => ChannelStartFence["snapshot"],
) {
  const reservations = new Map(
    Array.from(new Set(channelIds), (channelId) => {
      const store = getStore(channelId);
      const previous = store.startFence;
      const fence: ChannelStartFence = {
        state: "paused",
        snapshot:
          previous && previous.state !== "published"
            ? previous.snapshot
            : captureSnapshot(channelId),
      };
      return [channelId, { store, previous, fence }] as const;
    }),
  );
  // Capture every target before pausing any of them; a failed capture must not strand a sibling.
  for (const { store, fence } of reservations.values()) {
    store.startFence = fence;
  }
  return (
    outcome: "published" | "settled" | "rollback" | "failed",
    selected?: ReadonlySet<ChannelId> | readonly ChannelId[],
  ) => {
    for (const channelId of selected ?? reservations.keys()) {
      const reservation = reservations.get(channelId);
      if (!reservation) {
        continue;
      }
      const { store, previous, fence } = reservation;
      if (outcome === "published") {
        fence.state = outcome;
        continue;
      }
      reservations.delete(channelId);
      if (outcome === "failed") {
        fence.state = outcome;
      } else {
        store.startFence = outcome === "rollback" ? previous : undefined;
      }
    }
  };
}
