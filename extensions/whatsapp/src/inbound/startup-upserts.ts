import type { BaileysEventMap, WASocket } from "baileys";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { attachEmitterListener } from "./lifecycle.js";

const MAX_STARTUP_UPSERTS = 256;

type Upsert = BaileysEventMap["messages.upsert"];
type UpsertListener = (upsert: Upsert, receivedAt?: number) => void;
type BufferedUpsert = {
  upsert: Upsert;
  receivedAt: number;
};

type StartupUpserts = {
  hasSyncedHistory: boolean;
  handoff: (listener: UpsertListener) => () => void;
};

const startupUpserts = new WeakMap<WASocket, StartupUpserts>();

export function captureStartupUpserts(sock: WASocket): () => void {
  // Snapshot first-link sync state before the handshake so buffered initial
  // history keeps the first-link cutoff if accountSyncCounter increments early.
  const hasSyncedHistory = (sock.authState?.creds?.accountSyncCounter ?? 0) > 0;
  const queue: BufferedUpsert[] = [];
  let activeListener: UpsertListener | undefined;
  let disposed = false;
  let handedOff = false;
  let warned = false;
  let closeError: Error | undefined;
  const teardown = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    activeListener = undefined;
    queue.length = 0;
    detachUpserts();
    detachClose();
  };
  const dispose = () => {
    if (handedOff) {
      return;
    }
    teardown();
  };
  const detachUpserts = attachEmitterListener(sock.ev, "messages.upsert", (upsert) => {
    if (disposed) {
      return;
    }
    const receivedAt = Date.now();
    if (activeListener) {
      activeListener(upsert, receivedAt);
      return;
    }
    const overflow = queue.length === MAX_STARTUP_UPSERTS;
    if (overflow) {
      queue.shift();
    }
    queue.push({ upsert, receivedAt });
    if (overflow && !warned) {
      warned = true;
      createSubsystemLogger("gateway/channels/whatsapp").warn(
        "WhatsApp startup upsert buffer overflow; dropping oldest upserts",
      );
    }
  });
  const detachClose = attachEmitterListener(sock.ev, "connection.update", (update) => {
    if (update.connection === "close") {
      closeError = update.lastDisconnect?.error;
      teardown();
    }
  });
  startupUpserts.set(sock, {
    hasSyncedHistory,
    handoff: (listener) => {
      startupUpserts.delete(sock);
      if (disposed) {
        throw closeError ?? new Error("WhatsApp socket closed before inbox startup");
      }
      try {
        for (let entry = queue.shift(); entry; entry = queue.shift()) {
          listener(entry.upsert, entry.receivedAt);
          if (disposed) {
            throw closeError ?? new Error("WhatsApp socket closed before inbox startup");
          }
        }
        activeListener = listener;
        handedOff = true;
        detachClose();
        if (disposed) {
          throw closeError ?? new Error("WhatsApp socket closed before inbox startup");
        }
        return teardown;
      } catch (error) {
        teardown();
        throw error;
      }
    },
  });
  return dispose;
}

export function readStartupHasSyncedHistory(sock: WASocket): boolean | undefined {
  return startupUpserts.get(sock)?.hasSyncedHistory;
}

export function listenForStartupUpserts(sock: WASocket, listener: UpsertListener): () => void {
  const startup = startupUpserts.get(sock);
  return startup
    ? startup.handoff(listener)
    : attachEmitterListener(sock.ev, "messages.upsert", (upsert) => listener(upsert, Date.now()));
}
