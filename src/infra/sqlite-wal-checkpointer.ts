import { BroadcastChannel, getEnvironmentData, threadId } from "node:worker_threads";
import { getSqliteRuntimeCapabilities } from "./bun-sqlite-library.js";
import type {
  SqliteWalPeriodicRequest,
  SqliteWalPeriodicResult,
} from "./sqlite-wal-write-admission.js";
import { readDatabasePathIdentitySync } from "./sqlite-worker-identity.js";

// One checkpointer thread per process runs checkpoint-only WAL work for every
// writer connection, so a stalled checkpoint never holds a writer thread.
// Its connections ride the writer's custody: opened on the first request and
// closed when the writer releases the path, before the writer's own close.
export const SQLITE_WAL_CHECKPOINTER_CHANNEL = "openclaw.sqliteWalCheckpointer";
export const SQLITE_WAL_CHECKPOINTER_SLOT = "openclaw.sqliteWalCheckpointerSlot";

export type SqliteWalCheckpointerMessage =
  | {
      type: "checkpoint";
      id: number;
      from: number;
      path: string;
      key: string;
      birthtime?: string;
      request: SqliteWalPeriodicRequest;
    }
  | { type: "release"; id: number; from: number; path: string }
  | { type: "reply"; id: number; to: number; result?: SqliteWalPeriodicResult }
  | { type: "lost" };

/**
 * Slot word 0 is 1 while a checkpointer serves, 0 while one starts or restarts, and
 * SQLITE_WAL_CHECKPOINTER_UNAVAILABLE when none will serve until a retry. Only one runs at a time.
 */
export const SQLITE_WAL_CHECKPOINTER_UNAVAILABLE = -1;

export function readSqliteWalCheckpointerSlot(): Int32Array | undefined {
  const slot = getEnvironmentData(SQLITE_WAL_CHECKPOINTER_SLOT);
  return slot instanceof SharedArrayBuffer ? new Int32Array(slot) : undefined;
}

type Settle = (result: SqliteWalPeriodicResult | undefined) => void;
let client:
  | {
      channel: BroadcastChannel;
      post: (message: SqliteWalCheckpointerMessage) => void;
      pending: Map<number, Settle>;
      nextId: number;
    }
  | undefined;

function send(
  slot: Int32Array,
  message:
    | Omit<Extract<SqliteWalCheckpointerMessage, { type: "checkpoint" }>, "id" | "from">
    | Omit<Extract<SqliteWalCheckpointerMessage, { type: "release" }>, "id" | "from">,
): Promise<SqliteWalPeriodicResult | undefined> {
  if (Atomics.load(slot, 0) !== 1) {
    return Promise.resolve(undefined);
  }
  if (!client) {
    const channel = new BroadcastChannel(SQLITE_WAL_CHECKPOINTER_CHANNEL);
    const pending = new Map<number, Settle>();
    channel.addEventListener("message", (event) => {
      // SAFETY: only checkpointer clients and servers post on this channel.
      const data = (event as MessageEvent<SqliteWalCheckpointerMessage>).data;
      if (data.type === "reply" && data.to === threadId) {
        pending.get(data.id)?.(data.result);
      } else if (data.type === "lost") {
        for (const settle of pending.values()) {
          settle(undefined);
        }
      }
    });
    channel.unref();
    client = { channel, post: channel.postMessage.bind(channel), pending, nextId: 0 };
  }
  const { channel, post, pending } = client;
  const id = ++client.nextId;
  return new Promise((resolve) => {
    pending.set(id, (result) => {
      pending.delete(id);
      if (pending.size === 0) {
        channel.unref();
      }
      resolve(result);
    });
    channel.ref();
    post({ ...message, id, from: threadId });
    // A checkpointer that exited before reading the request never replies; its
    // cleared slot (or the "lost" broadcast) settles the request as a missed tick.
    if (Atomics.load(slot, 0) !== 1) {
      pending.get(id)?.(undefined);
    }
  });
}

export type SqliteWalCheckpointerClient = {
  /** True only while a checkpointer serves; until then the writer keeps SQLite's bound. */
  serving: () => boolean;
  /** Resolves undefined when no checkpointer ran the request (a missed tick). */
  checkpoint: (request: SqliteWalPeriodicRequest) => Promise<SqliteWalPeriodicResult | undefined>;
  release: () => Promise<void>;
};

export function connectSqliteWalCheckpointer(
  databasePath: string,
): SqliteWalCheckpointerClient | undefined {
  const slot = readSqliteWalCheckpointerSlot();
  // No checkpointer ever runs where an explicit close cannot prove native release
  // (see ensureSqliteWalCheckpointer); those writers keep SQLite's bound and no tick.
  if (!slot || !getSqliteRuntimeCapabilities().explicitSqliteCloseReleasesNativeResources) {
    return undefined;
  }
  // Read when the writer connects, right after it opened the file, so a later
  // replacement at this path fails the server's identity check.
  const identity = readDatabasePathIdentitySync(databasePath);
  let submitted = false;
  let released: Promise<void> | undefined;
  return {
    serving: () => Atomics.load(slot, 0) === 1,
    checkpoint: (request) => {
      if (released) {
        return Promise.resolve(undefined);
      }
      submitted = true;
      return send(slot, {
        type: "checkpoint",
        path: databasePath,
        key: identity.key,
        birthtime: identity.birthtime,
        request,
      });
    },
    // Only a client that submitted work has a server connection (and a request) to join.
    release: () =>
      (released ??= submitted
        ? send(slot, { type: "release", path: databasePath }).then(() => {})
        : Promise.resolve()),
  };
}
