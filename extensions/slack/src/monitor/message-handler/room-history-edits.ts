import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import type { SlackMonitorContext } from "../context.js";
import type { SlackEventScope } from "../event-scope.js";
import { getOrCreateWeakOwnerMap } from "../lru-map-cache.js";
import { resolveSlackUserMentions } from "./prepare-content.js";

type PendingHistory = NonNullable<GetReplyOptions["pendingGroupHistory"]>;
type ReadRows = () => readonly HistoryEntry[];
const windows = new WeakMap<SlackMonitorContext["app"], Map<string, Set<ReadRows>>>();
const senders = new WeakMap<HistoryEntry, readonly string[]>();
const revisions = new WeakMap<HistoryEntry, number>();

function roomKey(ctx: SlackMonitorContext, channel: string, scope?: SlackEventScope) {
  return JSON.stringify([ctx.accountId, scope?.teamId ?? ctx.teamId, channel]);
}

export function watchSlackRoomHistory(
  ctx: SlackMonitorContext,
  channel: string,
  scope?: SlackEventScope,
) {
  const key = roomKey(ctx, channel, scope);
  const rooms = getOrCreateWeakOwnerMap(windows, ctx.app);
  function watch(read: ReadRows) {
    const active = rooms.get(key) ?? new Set<ReadRows>();
    rooms.set(key, active);
    active.add(read);
    return () => {
      if (active.delete(read) && !active.size) {
        rooms.delete(key);
      }
    };
  }
  let rows: ReadRows = () => [];
  let release: (() => void) | undefined;
  const stop = () => {
    release?.();
    release = undefined;
    rows = () => [];
  };
  const retainQueuedRows: PendingHistory["retainQueuedRows"] = (pending, until) => {
    stop();
    if (!until.aborted) {
      until.addEventListener("abort", watch(pending), { once: true });
    }
    return (entry) => entry.body;
  };
  return {
    [Symbol.dispose]: stop,
    track(entry: HistoryEntry, senderId: string | undefined, editedTs?: string) {
      senders.set(entry, senderId ? [senderId] : []);
      if (editedTs) {
        revisions.set(entry, Number(editedTs));
      }
    },
    select(entries: readonly HistoryEntry[]) {
      if (!entries.length) {
        stop();
        return;
      }
      rows = () => entries;
      release ??= watch(() => rows());
    },
    pending(payload: { InboundHistory?: HistoryEntry[] }): PendingHistory {
      rows = () => payload.InboundHistory ?? [];
      return {
        owner: Symbol("slack-room-history"),
        key,
        limit: ctx.historyLimit,
        get rowCount() {
          return payload.InboundHistory?.length ?? 0;
        },
        senders,
        includesSender: () => false,
        retainQueuedRows,
      };
    },
  };
}

export type SlackRoomHistory = ReturnType<typeof watchSlackRoomHistory>;

export async function editSlackRoomHistory(
  ctx: SlackMonitorContext,
  scope: SlackEventScope | undefined,
  channel: string,
  messageId: string,
  senderId: string,
  readText: () => string | undefined,
  revision: number,
) {
  const rooms = windows.get(ctx.app);
  const key = roomKey(ctx, channel, scope);
  const active = rooms?.get(key);
  if (!active || !Number.isFinite(revision)) {
    return;
  }
  let text: string | undefined;
  const matches = new Set<HistoryEntry>();
  for (const read of active) {
    for (const entry of read()) {
      if (
        entry.messageId === messageId &&
        senders.get(entry)?.[0] === senderId &&
        revision > (revisions.get(entry) ?? Number(messageId))
      ) {
        text ??= readText();
        if (text === undefined) {
          return;
        }
        revisions.set(entry, revision);
        matches.add(entry);
      }
    }
  }
  if (text === undefined) {
    return;
  }
  const { render } = await resolveSlackUserMentions([text], (id) =>
    ctx.resolveUserName(id, scope, "cache-only"),
  );
  const body = render(text);
  for (const read of rooms?.get(key) ?? []) {
    for (const entry of read()) {
      if (matches.has(entry) && revisions.get(entry) === revision) {
        entry.body = body;
      }
    }
  }
}
