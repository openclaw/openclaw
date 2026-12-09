import { expect, it, vi } from "vitest";
import {
  applyQueueDropPolicy,
  countPendingQueueItems,
  waitForQueueDebounce,
} from "./queue-helpers.js";

type Item = { id: string; protected?: boolean };

it.each(["cancel", "requeue", "rollback"])("settles debounce after %s", async (mode) => {
  vi.stubEnv("OPENCLAW_TEST_FAST", "0");
  vi.useFakeTimers();
  try {
    const queue = { debounceMs: 1_000, lastEnqueuedAt: Date.now() };
    const controller = new AbortController();
    const settled = vi.fn();
    const wait = waitForQueueDebounce(queue, controller.signal).then(settled);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    if (mode === "cancel") {
      controller.abort(new Error("turn cancelled"));
    } else {
      if (mode === "rollback") {
        vi.setSystemTime(Date.now() - 60 * 60_000);
      } else {
        queue.lastEnqueuedAt = Date.now();
      }
      await vi.advanceTimersByTimeAsync(mode === "rollback" ? 499 : 999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    await wait;
    expect(settled).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

it("waits only for the remaining queue debounce time", async () => {
  vi.stubEnv("OPENCLAW_TEST_FAST", "0");
  vi.useFakeTimers();
  const controller = new AbortController();
  try {
    const settled = vi.fn();
    const wait = waitForQueueDebounce(
      { debounceMs: 1_000, lastEnqueuedAt: Date.now() - 750 },
      controller.signal,
    ).then(settled);
    await vi.advanceTimersByTimeAsync(249);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith(undefined);
    await wait;
  } finally {
    controller.abort();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

it.each([
  [true, false, false, 2, true],
  [false, true, false, 3, true],
  [false, false, true, 1, false],
  [true, false, true, 1, false],
  [false, true, true, 1, false],
] as const)(
  "protects queued work (active=%s, protectedFirst=%s, protectedLast=%s, cap=%s, admitted=%s)",
  (active, protectedFirst, protectedLast, cap, admitted) => {
    const first = { id: "first", protected: protectedFirst };
    const last = { id: "c", protected: protectedLast };
    const items: Item[] = admitted ? [first, { id: "a" }, { id: "b" }, last] : [first, last];
    const inFlight = active ? new Set([first, { id: "already-removed" }]) : undefined;
    expect(countPendingQueueItems(items, inFlight)).toBe(items.length - Number(active));
    const queue = { items, cap, dropPolicy: "old" as const };
    const onDrop = vi.fn();
    const result = applyQueueDropPolicy<Item>({
      queue,
      inFlight,
      isProtected: (item) => item.protected === true,
      onDrop,
    });
    expect(result).toBe(admitted);
    expect(onDrop.mock.calls).toEqual(admitted ? [[[{ id: "a" }, { id: "b" }]]] : []);
    expect(queue.items).toEqual([first, last]);
  },
);
