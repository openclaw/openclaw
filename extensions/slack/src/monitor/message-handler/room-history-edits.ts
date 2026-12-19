import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import type { SlackMonitorContext } from "../context.js";
import type { SlackEventScope } from "../event-scope.js";
import { getOrCreateWeakOwnerMap } from "../lru-map-cache.js";
import type { SlackThreadStarter } from "../thread.js";
import { resolveSlackUserMentions } from "./prepare-content.js";
import { resolveSlackTimestampMs } from "./timestamp.js";

type ReadRows = () => readonly HistoryEntry[];
const windows = new WeakMap<SlackMonitorContext["app"], Map<string, Set<ReadRows>>>();
const snapshots = new WeakMap<
  HistoryEntry,
  { senderId: string | undefined; revision: number; text: string; editedTs?: string }
>();

function roomKey(ctx: SlackMonitorContext, channel: string, scope?: SlackEventScope) {
  return JSON.stringify([ctx.accountId, scope?.teamId ?? ctx.teamId, channel]);
}

export function watchSlackRoomHistory(
  ctx: SlackMonitorContext,
  channel: string,
  scope?: SlackEventScope,
  signal?: AbortSignal,
) {
  const key = roomKey(ctx, channel, scope);
  const rooms = getOrCreateWeakOwnerMap(windows, ctx.app);
  const entriesByMessage = new WeakMap<SlackThreadStarter, HistoryEntry>();
  const entryFor = (message: SlackThreadStarter) => {
    let entry = entriesByMessage.get(message);
    if (!entry) {
      entry = {
        sender: message.userId ?? `Bot (${message.botId ?? "unknown"})`,
        body: message.text,
        timestamp: resolveSlackTimestampMs(message.ts),
        messageId: message.ts,
      };
      entriesByMessage.set(message, entry);
      snapshots.set(entry, {
        senderId: message.userId ?? message.botId,
        revision: Number(message.editedTs ?? message.ts),
        text: message.text,
        editedTs: message.editedTs,
      });
    }
    return entry;
  };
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
  signal?.addEventListener("abort", stop, { once: true });
  return {
    [Symbol.dispose]() {
      signal?.removeEventListener("abort", stop);
      stop();
    },
    entryFor,
    snapshot(message: SlackThreadStarter): SlackThreadStarter {
      const snapshot = snapshots.get(entryFor(message));
      return snapshot ? { ...message, text: snapshot.text, editedTs: snapshot.editedTs } : message;
    },
    select(entries: readonly HistoryEntry[]) {
      if (signal?.aborted || !entries.length) {
        stop();
        return;
      }
      rows = () => entries;
      release ??= watch(() => rows());
    },
  };
}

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
      const snapshot = snapshots.get(entry);
      if (
        entry.messageId === messageId &&
        snapshot?.senderId === senderId &&
        revision > snapshot.revision
      ) {
        text ??= readText();
        if (text === undefined) {
          return;
        }
        snapshot.revision = revision;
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
      const snapshot = snapshots.get(entry);
      if (matches.has(entry) && snapshot?.revision === revision) {
        entry.body = body;
        snapshot.text = text;
        snapshot.editedTs = String(revision);
      }
    }
  }
}
