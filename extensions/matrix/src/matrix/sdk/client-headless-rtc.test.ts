import { ClientEvent, createClient, RoomStateEvent, SyncState } from "matrix-js-sdk/lib/matrix.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { disableHeadlessMatrixRtc } from "./client-headless-rtc.js";

afterEach(() => vi.restoreAllMocks());

describe("disableHeadlessMatrixRtc", () => {
  it("disables matrixRTC.start while preserving SDK one-shot Sync cleanup", async () => {
    const abortFetch = new AbortController();
    const client = createClient({
      baseUrl: "https://matrix.example.org",
      accessToken: "test-token",
      userId: "@bot:example.org",
      fetchFn: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(new DOMException("aborted", "AbortError"));
          if (init?.signal?.aborted || abortFetch.signal.aborted) {
            abort();
            return;
          }
          init?.signal?.addEventListener("abort", abort, { once: true });
          abortFetch.signal.addEventListener("abort", abort, { once: true });
        }),
    });

    const beforeSyncListeners = [...client.listeners(ClientEvent.Sync)];
    const protoStartSpy = vi.spyOn(
      Object.getPrototypeOf(client.matrixRTC) as { start: () => void },
      "start",
    );
    const stopSpy = vi.spyOn(client.matrixRTC, "stop");

    disableHeadlessMatrixRtc(client);

    expect(stopSpy).not.toHaveBeenCalled();
    expect(client.listeners(ClientEvent.Sync)).toEqual(beforeSyncListeners);

    const disabledStartSpy = vi.spyOn(client.matrixRTC, "start");
    const startPromise = client.startClient();
    try {
      const addedSyncListeners = client
        .listeners(ClientEvent.Sync)
        .filter((listener) => !beforeSyncListeners.includes(listener));
      expect(addedSyncListeners).toHaveLength(1);
      const rtcSyncListener = addedSyncListeners[0];

      vi.spyOn(client, "isInitialSyncComplete").mockReturnValue(true);
      client.emit(ClientEvent.Sync, SyncState.Prepared, null);

      expect(disabledStartSpy).toHaveBeenCalledTimes(1);
      expect(protoStartSpy).not.toHaveBeenCalled();
      expect(client.listeners(ClientEvent.Sync)).not.toContain(rtcSyncListener);
      expect(client.listenerCount(ClientEvent.Room)).toBe(0);
      expect(client.listenerCount(ClientEvent.Event)).toBe(0);
      expect(client.listenerCount(RoomStateEvent.Events)).toBe(0);

      client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Prepared);
      expect(disabledStartSpy).toHaveBeenCalledTimes(1);
    } finally {
      abortFetch.abort();
      await startPromise;
      client.stopClient();
    }
  });
});
