import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
// @vitest-environment jsdom
import { bindUiTimeouts } from "../../lib/ui-timeouts.ts";
import { useMockCleanup } from "../../test-helpers/mock-cleanup.ts";
import { UsageRefreshPolicy } from "./refresh-policy.ts";

const USAGE_PAYLOAD_TTL_MS = 5 * 60_000;
const NOW_MS = 1_000_000;

const reload = vi.fn(async () => undefined);
const onIncompleteUsageExhausted = vi.fn();
let policy: UsageRefreshPolicy;
let loading = false;

async function exhaustRetries() {
  policy.markProviderLoaded(null);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await vi.advanceTimersByTimeAsync(5_000 * 2 ** attempt);
    policy.markProviderLoaded(null);
  }
}

beforeEach(() => {
  loading = false;
  reload.mockClear();
  onIncompleteUsageExhausted.mockClear();
  policy = new UsageRefreshPolicy({
    isSessionLoading: () => loading,
    isProviderLoading: () => false,
    reload,
    onIncompleteUsageExhausted,
  });
  vi.useFakeTimers();
  vi.setSystemTime(NOW_MS);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});

useMockCleanup({ realTimers: true });

it.each([false, true])("defers hidden work until visible (interrupted: %s)", (interrupted) => {
  loading = interrupted;
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  policy.markSessionsLoaded(interrupted ? NOW_MS : NOW_MS - USAGE_PAYLOAD_TTL_MS);
  policy.markProviderLoaded(NOW_MS);
  if (interrupted) {
    policy.interrupt();
    loading = false;
  }

  void policy.request("reconnect");
  expect(reload).not.toHaveBeenCalled();

  visibility.mockReturnValue("visible");
  void policy.request("focus");
  expect(reload).toHaveBeenCalledOnce();
  expect(reload).toHaveBeenLastCalledWith({ sessions: true, provider: false });
});

it.each([
  [100, []],
  [5_000, [5_000]],
  [45_000, [5_000, 10_000, 20_000]],
  [55_000, [5_000, 10_000, 20_000, 20_000]],
] as const)(
  "uses the configured %s ms retry window without changing backoff",
  async (budget, delays) => {
    onTestFinished(
      bindUiTimeouts((key) => (key === "ui.usage.incomplete-retry" ? budget : undefined)),
    );
    policy.markProviderLoaded(null);
    for (const [index, delay] of delays.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(reload).toHaveBeenCalledTimes(index);
      await vi.advanceTimersByTimeAsync(1);
      expect(reload).toHaveBeenCalledTimes(index + 1);
      policy.markProviderLoaded(null);
    }
    expect(policy.incompleteUsageExhausted).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reload).toHaveBeenCalledTimes(delays.length);
    expect(onIncompleteUsageExhausted).toHaveBeenCalledOnce();
  },
);

it.each(["late timer", "deferred poll"])(
  "does not start a %s after retry expiry",
  async (reason) => {
    onTestFinished(
      bindUiTimeouts((key) => (key === "ui.usage.incomplete-retry" ? 6_000 : undefined)),
    );
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    policy.markProviderLoaded(null);
    loading = reason === "deferred poll";
    now.mockReturnValue(loading ? 5_000 : 6_001);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reload).not.toHaveBeenCalled();
    now.mockReturnValue(6_001);
    loading = false;
    await policy.flushPending();
    expect(reload).not.toHaveBeenCalled();
    expect(onIncompleteUsageExhausted).toHaveBeenCalledOnce();
  },
);

it("refreshes an expired provider plan without rereading fresh sessions", async () => {
  policy.markSessionsLoaded(NOW_MS);
  policy.markProviderLoaded(NOW_MS - USAGE_PAYLOAD_TTL_MS);

  await policy.request("focus");

  expect(reload).toHaveBeenCalledExactlyOnceWith({ sessions: false, provider: true });
});

it.each(["manual", "focus", "reconnect"] as const)(
  "restarts an exhausted retry budget: %s",
  async (reset) => {
    await exhaustRetries();
    expect(reload).toHaveBeenCalledTimes(3);
    expect(policy.incompleteUsageExhausted).toBe(true);
    policy.markProviderLoaded(null);
    expect(onIncompleteUsageExhausted).toHaveBeenCalledOnce();
    await policy.request(reset);
    policy.markProviderLoaded(null);
    expect(policy.incompleteUsageExhausted).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reload).toHaveBeenCalledTimes(5);
  },
);

it.each(["completion", "identity change", "disposal"] as const)(
  "cancels the previous retry timer on %s",
  async (reason) => {
    policy.markProviderLoaded(null);
    await vi.advanceTimersByTimeAsync(1_000);
    if (reason === "disposal") {
      policy.dispose();
    } else if (reason === "identity change") {
      policy.resetPayload();
    } else {
      policy.markProviderLoaded(Date.now());
    }
    await vi.advanceTimersByTimeAsync(4_000);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reload).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  "replays a provider poll without forcing a session read (publication: %s)",
  async (publication) => {
    loading = true;
    await policy.request("poll");
    if (publication) {
      await policy.request("publication");
    }
    expect(reload).not.toHaveBeenCalled();
    loading = false;
    await policy.flushPending();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenLastCalledWith({ sessions: publication, provider: true });
  },
);
