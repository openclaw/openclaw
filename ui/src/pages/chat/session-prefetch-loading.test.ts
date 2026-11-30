/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import { readChatSessionSnapshot } from "./session-message-cache.ts";
import {
  createSessionPrefetchFixture,
  prefetchHistoryRequest,
  prefetchHistoryResult,
  prefetchSessionRow,
  prefetchSnapshotHost,
  prefetchState,
  PREFETCH_TEST_NOW,
  settleSessionPrefetch,
} from "./session-prefetch.test-support.ts";

const delivery = vi.hoisted(() => ({
  attempts: 0,
  delivered: false,
  fail: Promise.withResolvers<void>(),
  release: Promise.withResolvers<void>(),
  loaded: Promise.withResolvers<void>(),
}));

vi.mock("./session-prefetch-history.ts", async (original) => {
  if (++delivery.attempts === 1) {
    await delivery.fail.promise;
    throw new Error("Prefetch module delivery failed");
  }
  await delivery.release.promise;
  const runtime = await original<typeof import("./session-prefetch-history.ts")>();
  delivery.delivered = true;
  delivery.loaded.resolve();
  return runtime;
});

async function advanceColdPrefetch() {
  await vi.advanceTimersByTimeAsync(75);
  await settleSessionPrefetch();
}

it("releases failed and retired cold prefetch cycles before a fresh intent uses the module", async () => {
  const fixture = createSessionPrefetchFixture();
  const key = "agent:main:intended";
  const request = prefetchHistoryRequest();
  const index = vi.spyOn(fixture.store, "loadSavedAtIndex");
  const capture = vi.spyOn(fixture.store, "captureReadScope");
  const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
  try {
    fixture.updatePrefetch(
      prefetchState(request, [prefetchSessionRow(key, PREFETCH_TEST_NOW - 1)]),
    );
    fixture.intend(key);
    await advanceColdPrefetch();
    expect(delivery.attempts).toBe(1);
    expect(request).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    delivery.fail.resolve();
    await settleSessionPrefetch();
    expect(debug).toHaveBeenCalledWith("[chat-session-prefetch] cycle failed", expect.any(Error));

    fixture.intend("");
    fixture.intend(key);
    await advanceColdPrefetch();
    expect(index).toHaveBeenCalledTimes(2);
    fixture.intend("");
    await settleSessionPrefetch();
    expect(delivery.delivered).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();

    // A retired cold wait must release the serial cycle before module delivery.
    fixture.intend(key);
    await advanceColdPrefetch();
    expect(index).toHaveBeenCalledTimes(3);
    expect(delivery.attempts).toBe(2);
    expect(request).not.toHaveBeenCalled();
    delivery.release.resolve();
    await delivery.loaded.promise;
    await settleSessionPrefetch();
    expect(request).toHaveBeenCalledOnce();
    expect(
      readChatSessionSnapshot(fixture.cache, prefetchSnapshotHost, { sessionKey: key })?.messages,
    ).toEqual(prefetchHistoryResult(key).messages);
  } finally {
    delivery.fail.resolve();
    delivery.release.resolve();
    await fixture.dispose();
  }
});
