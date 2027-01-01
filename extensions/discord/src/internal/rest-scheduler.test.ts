import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { MAX_DATE_TIMESTAMP_MS, MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RateLimitError } from "./rest-errors.js";
import { RestScheduler } from "./rest-scheduler.js";
import { createJsonResponse } from "./test-builders.test-support.js";

const messageRequest = {
  method: "POST",
  path: "/channels/c1/messages",
  priority: "standard",
} as const;
function recordLimit<T>(scheduler: RestScheduler<T>, retry_after: number, headers?: HeadersInit) {
  const body = { retry_after, global: headers === undefined };
  scheduler.recordResponse(
    "POST /channels/c1/messages",
    messageRequest.path,
    createJsonResponse(body, { status: 429, headers }),
    body,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("RestScheduler", () => {
  it("bounds the queue at 1000 requests and accepts work after draining", async () => {
    const release = createDeferred<void>();
    let active = 0;
    let peak = 0;
    const scheduler = new RestScheduler(async (request) => {
      expect(request.path).not.toContain("cancelled");
      active += 1;
      peak = Math.max(peak, active);
      await release.promise;
      active -= 1;
    });
    const controller = new AbortController();
    const enqueue = (guild: string, signal?: AbortSignal) =>
      scheduler.enqueue({
        method: "GET",
        path: `/guilds/${guild}/roles`,
        priority: "background",
        signal,
      });
    const requests = Array.from({ length: 999 }, (_, index) => enqueue(`g${index}`));
    const cancelled = enqueue("cancelled", controller.signal);
    expect(() => enqueue("overflow")).toThrow("Discord request queue is full");
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    requests.push(enqueue("replacement"));

    release.resolve();
    await Promise.all(requests);
    await enqueue("after-drain");
    expect(peak).toBe(4);
  });

  it("limits a rate-limited request to three retries", async () => {
    const executor = vi.fn(async () => {
      const body = { message: "Rate limited", retry_after: 0.1, global: false };
      throw new RateLimitError(createJsonResponse(body, { status: 429 }), body);
    });
    const scheduler = new RestScheduler(executor);

    await expect(
      scheduler.enqueue({ method: "GET", path: "/channels/c1/messages", priority: "background" }),
    ).rejects.toBeInstanceOf(RateLimitError);

    expect(executor).toHaveBeenCalledTimes(4);
  });

  it("keeps the CLI alive during a rate limit until the last request is cancelled", async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(globalThis, "setTimeout");
    const scheduler = new RestScheduler(async () => "sent");
    recordLimit(scheduler, 1);
    const controller = new AbortController();
    const request = scheduler.enqueue({ ...messageRequest, signal: controller.signal });

    expect(timeout.mock.results[0]?.value.hasRef()).toBe(true);
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves a shared bucket across an idle global pause", async () => {
    vi.useFakeTimers({ now: 0 });
    const gate = createDeferred<void>();
    const dispatched: number[] = [];
    const scheduler = new RestScheduler(async (req) => {
      dispatched.push(Date.now());
      if (dispatched.length <= 2) {
        await gate.promise;
        const headers = {
          "X-RateLimit-Bucket": "shared",
          "X-RateLimit-Remaining": "1",
          "X-RateLimit-Reset-After": "5",
        };
        scheduler.recordResponse(req.routeKey, req.path, createJsonResponse({}, { headers }), {});
      }
    });
    const sendPair = () =>
      Promise.all(
        ["a", "b"].map((id) =>
          scheduler.enqueue({
            ...messageRequest,
            method: "PATCH",
            path: `/channels/c1/messages/${id}`,
          }),
        ),
      );

    const learning = sendPair();
    recordLimit(scheduler, 4);
    gate.resolve();
    await learning;
    const pending = sendPair();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(dispatched).toEqual([0, 0, 4_000]);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(dispatched).toEqual([0, 0, 4_000, 5_000]);
  });

  it("does not keep an idle global pause alive after the last request settles", async () => {
    vi.useFakeTimers();
    const scheduler = new RestScheduler(async () => "sent");
    const active = scheduler.enqueue(messageRequest);
    recordLimit(scheduler, 4);
    await active;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores deadlines beyond the Date range", async () => {
    vi.useFakeTimers({ now: MAX_DATE_TIMESTAMP_MS });
    const executor = vi.fn(async () => "sent");
    const scheduler = new RestScheduler(executor);
    recordLimit(scheduler, 1);
    const request = scheduler.enqueue(messageRequest);
    expect(executor).toHaveBeenCalledTimes(1);
    await expect(request).resolves.toBe("sent");
  });

  it.each(["global", "route"])(
    "releases the last %s wait while other requests are in flight",
    async (scope) => {
      vi.useFakeTimers({ now: 1_000 });
      const first = createDeferred<void>();
      const second = createDeferred<void>();
      const executor = vi.fn(() => second.promise).mockReturnValueOnce(first.promise);
      const scheduler = new RestScheduler(executor);
      const active = scheduler.enqueue({ ...messageRequest, path: "/channels/c2/messages" });
      const other = scheduler.enqueue({ ...messageRequest, path: "/channels/c3/messages" });
      recordLimit(scheduler, 1, scope === "global" ? undefined : {});
      const controller = new AbortController();
      const waiting = scheduler.enqueue({ ...messageRequest, signal: controller.signal });
      expect(vi.getTimerCount()).toBe(1);

      controller.abort();
      await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
      expect(vi.getTimerCount()).toBe(0);
      first.resolve();
      await active;
      expect(vi.getTimerCount()).toBe(0);
      second.resolve();
      await other;
      expect(executor).toHaveBeenCalledTimes(2);
    },
  );

  it("caps oversized route rate-limit drain waits before scheduling", async () => {
    vi.useFakeTimers({ now: 1_000 });
    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const first = createDeferred<unknown>();
    const scheduler = new RestScheduler(() => first.promise);

    const active = scheduler.enqueue(messageRequest);
    recordLimit(scheduler, 0, {
      "X-RateLimit-Bucket": "bucket-1",
      "X-RateLimit-Remaining": "0",
      "X-RateLimit-Reset-After": String((MAX_TIMER_TIMEOUT_MS + 1_000_000) / 1000),
    });
    const queued = scheduler.enqueue(messageRequest);
    first.resolve({ ok: true });
    await expect(active).resolves.toEqual({ ok: true });

    expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), MAX_TIMER_TIMEOUT_MS);
    queued.catch(() => undefined);
  });

  it("requeues 429 retries ahead of newer pending requests in the same bucket", async () => {
    vi.useFakeTimers({ now: 1_000 });
    const delivered: string[] = [];
    let retried = false;
    const scheduler = new RestScheduler<string>(async (req) => {
      if (req.data === "first" && !retried) {
        retried = true;
        recordLimit(scheduler, 0.5, { "X-RateLimit-Bucket": "bucket-msg" });
        const body = { message: "Rate limited", retry_after: 0.5, global: false };
        throw new RateLimitError(createJsonResponse(body, { status: 429 }), body);
      }
      delivered.push(req.data ?? "");
      return req.data;
    });
    const reqs = ["first", "second"].map((data) => scheduler.enqueue({ ...messageRequest, data }));
    await vi.advanceTimersByTimeAsync(500);
    await expect(Promise.all(reqs)).resolves.toEqual(["first", "second"]);
    expect(delivered).toEqual(["first", "second"]);
  });

  it("reschedules drain earlier when another bucket resets sooner", async () => {
    vi.useFakeTimers({ now: 1_000 });
    const executed: string[] = [];
    const scheduler = new RestScheduler<string>(async (req) => {
      executed.push(req.data ?? "");
      return req.data;
    });
    const exhaust = (ch: string, bucket: string, resetAfter: string) => {
      const headers = {
        "X-RateLimit-Bucket": bucket,
        "X-RateLimit-Remaining": "0",
        "X-RateLimit-Reset-After": resetAfter,
      };
      const path = `/channels/${ch}/messages`;
      scheduler.recordResponse(`POST ${path}`, path, createJsonResponse({}, { headers }), {});
    };
    exhaust("c1", "bucket-a", "60");
    const reqA = scheduler.enqueue({ ...messageRequest, data: "a" });
    exhaust("c2", "bucket-b", "1");
    const reqB = scheduler.enqueue({ ...messageRequest, path: "/channels/c2/messages", data: "b" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(executed).toEqual(["b"]);
    await expect(reqB).resolves.toBe("b");
    await vi.advanceTimersByTimeAsync(59_000);
    expect(executed).toEqual(["b", "a"]);
    await expect(reqA).resolves.toBe("a");
  });

  it.each([
    ["first-then-second", [0, 1]],
    ["second-then-first", [1, 0]],
  ] as const)("keeps enqueue order across shared-bucket 429 retries (%s)", async (_, order) => {
    vi.useFakeTimers({ now: 1_000 });
    const delivered: string[] = [];
    const gates = [createDeferred<void>(), createDeferred<void>()] as const;
    const retried = new Set<string>();
    const scheduler = new RestScheduler<string>(async (req) => {
      const id = req.data ?? "";
      if ((id === "m1" || id === "m3") && !retried.has(id)) {
        retried.add(id);
        await (id === "m1" ? gates[0] : gates[1]).promise;
        const body = { message: "Rate limited", retry_after: 0.2, global: false };
        const res = createJsonResponse(body, {
          status: 429,
          headers: { "X-RateLimit-Bucket": "shared-edit" },
        });
        scheduler.recordResponse(req.routeKey, req.path, res, body);
        throw new RateLimitError(res, body);
      }
      delivered.push(id);
      return id;
    });
    const patch = (m: string, data: string) =>
      scheduler.enqueue({
        ...messageRequest,
        method: "PATCH",
        path: `/channels/c1/messages/${m}`,
        data,
      });
    const reqs = [patch("1", "m1"), patch("1", "m2"), patch("2", "m3"), patch("1", "m4")];
    gates[order[0]].resolve();
    await Promise.resolve();
    gates[order[1]].resolve();
    await vi.advanceTimersByTimeAsync(200);
    await expect(Promise.all(reqs)).resolves.toEqual(["m1", "m2", "m3", "m4"]);
    expect(delivered).toEqual(["m1", "m2", "m3", "m4"]);
  });
});
