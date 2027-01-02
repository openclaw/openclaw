/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  clearChatMessagesFromCache,
  readChatSessionSnapshot,
  type ChatMessageCache,
} from "./session-message-cache.ts";
import {
  createSessionPrefetchFixture,
  prefetchState,
  advanceSessionPrefetch as advancePrefetch,
  PREFETCH_TEST_NOW as NOW,
  prefetchSnapshotHost as snapshotHost,
  prefetchSessionRow as row,
  prefetchHistoryResult as historyResult,
  settleSessionPrefetch as settlePromises,
} from "./session-prefetch.test-support.ts";
import { clearStoredChatSnapshots } from "./session-snapshot-invalidation.ts";
import { resolveChatSnapshotKey } from "./session-snapshot-key.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";
const cacheKey = (sessionKey: string) => resolveChatSnapshotKey(snapshotHost, { sessionKey });
describe("prefetch read retirement", () => {
  let fixture: ReturnType<typeof createSessionPrefetchFixture>;
  let cache: ChatMessageCache;
  let store: SessionSnapshotStore;
  let updatePrefetch: ReturnType<typeof createSessionPrefetchFixture>["updatePrefetch"];
  beforeEach(() => {
    fixture = createSessionPrefetchFixture();
    ({ cache, store, updatePrefetch } = fixture);
  });
  afterEach(async () => fixture.dispose());
  it.each([
    "opening the chat",
    "foreground loading",
    "hidden document",
    "disconnect",
    "target invalidation",
    "profile clear",
  ] as const)(
    "retires a held prefetch after %s without following an abandoned cursor reset",
    async (change) => {
      const key = "agent:main:obsolete";
      const response = createDeferred<
        ReturnType<typeof historyResult> | { kind: "reset"; reason: string }
      >();
      const started = createDeferred();
      let signal: AbortSignal | undefined;
      const snapshot = prefetchState(
        (_method, _params, options) => {
          signal = options?.signal;
          started.resolve();
          return response.promise;
        },
        [row(key, NOW - 1), row("agent:main:next", NOW - 2)],
      );
      const request = vi.spyOn(snapshot.client!, "request");
      onTestFinished(() => response.resolve(historyResult(key)));
      updatePrefetch(snapshot);
      await advancePrefetch();
      await started.promise;
      expect(request).toHaveBeenCalledOnce();

      if (change === "opening the chat") {
        updatePrefetch({ ...snapshot, openSessionKeys: [key] });
      } else if (change === "foreground loading") {
        updatePrefetch({ ...snapshot, loadingSessionKeys: snapshot.openSessionKeys });
      } else if (change === "hidden document") {
        fixture.setVisibility("hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      } else if (change === "disconnect") {
        updatePrefetch({ ...snapshot, client: null });
      } else if (change === "target invalidation") {
        clearChatMessagesFromCache(cache, snapshotHost, { sessionKey: key });
      } else {
        await clearStoredChatSnapshots();
      }

      expect(signal?.aborted).toBe(true);
      response.resolve({ kind: "reset", reason: "stale-cursor" });
      await settlePromises();
      expect(request).toHaveBeenCalledOnce();
      expect(readChatSessionSnapshot(cache, snapshotHost, { sessionKey: key })).toBeNull();
      await store.flush();
      expect(await store.read(cacheKey(key))).toBeNull();
    },
  );

  it("keeps a held prefetch when a different session is invalidated", async () => {
    const key = "agent:main:current";
    const response = createDeferred<ReturnType<typeof historyResult>>();
    const started = createDeferred();
    let signal: AbortSignal | undefined;
    const snapshot = prefetchState(
      (_method, _params, options) => {
        signal = options?.signal;
        started.resolve();
        return response.promise;
      },
      [row(key, NOW - 1)],
    );
    onTestFinished(() => response.resolve(historyResult(key)));
    updatePrefetch(snapshot);
    await advancePrefetch();
    await started.promise;
    clearChatMessagesFromCache(cache, snapshotHost, { sessionKey: "agent:main:other" });
    expect(signal?.aborted).toBe(false);
    response.resolve(historyResult(key));
    await settlePromises();
    expect(readChatSessionSnapshot(cache, snapshotHost, { sessionKey: key })?.messages).toEqual(
      historyResult(key).messages,
    );
  });
});
