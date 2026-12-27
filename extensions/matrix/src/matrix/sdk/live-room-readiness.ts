import type { EventEmitter } from "node:events";
import type { MatrixClient } from "matrix-js-sdk/lib/matrix.js";
import { RoomEvent } from "matrix-js-sdk/lib/models/room.js";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { awaitMatrixStartupWithAbort } from "../startup-abort.js";
import type { MatrixSyncState } from "../sync-state.js";
import { noop } from "./logger.js";
import { type MatrixSendCurrentnessCheck, withMatrixSendCurrentness } from "./send-currentness.js";

type MatrixLiveSyncSnapshot = {
  state: MatrixSyncState | null;
  fromCache: boolean;
};

type MatrixLiveEncryptedRoomParams = {
  client: MatrixClient;
  emitter: EventEmitter;
  roomId: string;
  assertActive: () => void;
  getSync: () => MatrixLiveSyncSnapshot;
};

function roomChangedError() {
  return new Error("Matrix live encrypted room changed before dispatch; retry the send");
}

export async function withMatrixLiveEncryptedRoom<T>(
  owner: object,
  run: (assertCurrent: () => void) => Promise<T>,
  params: MatrixLiveEncryptedRoomParams & {
    generationSignal: AbortSignal;
    abortSignal?: AbortSignal;
    initializeCrypto: () => Promise<void>;
    operations: Set<Promise<() => void>>;
  },
): Promise<T> {
  const membership = new AbortController();
  const signal = AbortSignal.any([
    membership.signal,
    params.generationSignal,
    ...(params.abortSignal ? [params.abortSignal] : []),
  ]);
  const active = (async () => {
    signal.throwIfAborted();
    params.assertActive();
    await params.initializeCrypto();
    signal.throwIfAborted();
    params.assertActive();
    return await probeMatrixLiveEncryptedRoom({ ...params, signal });
  })();
  params.operations.add(active);
  void active.finally(() => params.operations.delete(active)).catch(noop);
  const stopped = createDeferred<never>();
  const onSyncState = (state: MatrixSyncState | null) => {
    if (state === "STOPPED") {
      stopped.reject(new Error("Matrix sync stopped while waiting for a live encrypted room"));
    }
  };
  params.emitter.on("sync.state", onSyncState);
  let assertCurrent: MatrixSendCurrentnessCheck;
  try {
    onSyncState(params.getSync().state);
    assertCurrent = await Promise.race([
      awaitMatrixStartupWithAbort(active, signal),
      stopped.promise,
    ]);
  } finally {
    params.emitter.off("sync.state", onSyncState);
  }
  assertCurrent();
  // Losing membership retires this send even if the bot rejoins while a shared
  // key claim is pending. The scheduler can release other rooms immediately.
  const room = params.client.getRoom(params.roomId);
  const onMembership = () => {
    if (room?.getMyMembership() !== "join") {
      membership.abort(roomChangedError());
    }
  };
  room?.on(RoomEvent.MyMembership, onMembership);
  try {
    return await withMatrixSendCurrentness(owner, assertCurrent, () => run(assertCurrent), signal);
  } finally {
    room?.off(RoomEvent.MyMembership, onMembership);
  }
}

async function probeMatrixLiveEncryptedRoom(
  params: MatrixLiveEncryptedRoomParams & { signal: AbortSignal },
): Promise<MatrixSendCurrentnessCheck> {
  let changed: boolean;
  let wake: (() => void) | undefined;
  const onChange = () => {
    changed = true;
    wake?.();
  };
  const assertActive = () => {
    params.signal.throwIfAborted();
    params.assertActive();
    if (params.getSync().state === "STOPPED") {
      throw new Error("Matrix sync stopped while waiting for a live encrypted room");
    }
  };
  const events = ["sync.state", "room.event", "room.join"];
  for (const event of events) {
    params.emitter.on(event, onChange);
  }
  params.signal.addEventListener("abort", onChange);
  try {
    for (;;) {
      changed = false;
      assertActive();
      const room = params.client.getRoom(params.roomId);
      const crypto = params.client.getCrypto();
      const isCurrent = (retryingCiphertext = false) => {
        const current = params.getSync();
        return (
          !current.fromCache &&
          (current.state === "PREPARED" ||
            current.state === "SYNCING" ||
            (retryingCiphertext && current.state === "RECONNECTING")) &&
          room != null &&
          params.client.getRoom(params.roomId) === room &&
          room.getMyMembership() === "join" &&
          crypto != null &&
          params.client.getCrypto() === crypto
        );
      };
      if (isCurrent() && crypto) {
        const encrypted = await crypto.isEncryptionEnabledInRoom(params.roomId);
        assertActive();
        if (!isCurrent()) {
          continue;
        }
        const isEncrypted = () => encrypted || room?.hasEncryptionStateEvent() === true;
        if (isEncrypted()) {
          return (phase) => {
            assertActive();
            // A transient sync retry need not invalidate ciphertext already sent.
            // New encryption still needs live device state, even on a manual resend.
            if (!isCurrent(phase === "encrypted-retry") || !isEncrypted()) {
              throw roomChangedError();
            }
          };
        }
      }
      if (!changed) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    }
  } finally {
    for (const event of events) {
      params.emitter.off(event, onChange);
    }
    params.signal.removeEventListener("abort", onChange);
  }
}
