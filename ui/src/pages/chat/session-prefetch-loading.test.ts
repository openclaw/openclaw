/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import { readChatSessionSnapshot } from "./session-message-cache.ts";
import {
  advanceSessionPrefetch,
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

vi.mock("./chat-pane-history-packets.runtime.ts", async (original) => {
  if (++delivery.attempts === 1) {
    await delivery.fail.promise;
    throw new Error("Prefetch module delivery failed");
  }
  await delivery.release.promise;
  const runtime = await original<typeof import("./chat-pane-history-packets.runtime.ts")>();
  delivery.delivered = true;
  delivery.loaded.resolve();
  return runtime;
});

it("releases failed and retired cold prefetch reads before a fresh intent uses the module", async () => {
  const fixture = createSessionPrefetchFixture();
  const key = "agent:main:intended";
  const request = prefetchHistoryRequest();
  const capture = vi.spyOn(fixture.store, "captureReadScope");
  const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
  try {
    fixture.updatePrefetch(
      prefetchState(request, [prefetchSessionRow(key, PREFETCH_TEST_NOW - 1)]),
    );
    fixture.intend(key);
    await advanceSessionPrefetch(75);
    expect(request).not.toHaveBeenCalled();
    expect(capture).toHaveBeenCalledOnce();
    const failedScope = capture.mock.results[0]!.value;
    const failedDispose = vi.spyOn(failedScope, "dispose");
    delivery.fail.resolve();
    await settleSessionPrefetch();
    expect(failedDispose).toHaveBeenCalledOnce();
    expect(debug).toHaveBeenCalledWith(
      expect.stringContaining("history fetch failed"),
      expect.objectContaining({
        cause: expect.objectContaining({ message: "Prefetch module delivery failed" }),
      }),
    );
    expect(request).not.toHaveBeenCalled();

    fixture.intend("");
    fixture.intend(key);
    await advanceSessionPrefetch(75);
    expect(capture).toHaveBeenCalledTimes(2);
    const retiredScope = capture.mock.results[1]!.value;
    const retiredDispose = vi.spyOn(retiredScope, "dispose");
    fixture.intend("");
    await settleSessionPrefetch();
    expect(retiredDispose).toHaveBeenCalledOnce();
    expect(delivery.delivered).toBe(false);
    expect(request).not.toHaveBeenCalled();

    // Neither a failed import nor a retired wait consumed the network cooldown.
    fixture.intend(key);
    await advanceSessionPrefetch(75);
    expect(capture).toHaveBeenCalledTimes(3);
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
