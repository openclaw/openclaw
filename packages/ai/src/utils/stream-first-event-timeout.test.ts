import { promiseHooks } from "node:v8";
import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createFirstStreamEventAbortController,
  withFirstStreamEventTimeout,
} from "./stream-first-event-timeout.js";

function createStream(next: () => Promise<IteratorResult<unknown>> = () => new Promise(() => {})) {
  const close = vi
    .fn<() => Promise<IteratorResult<unknown>>>()
    .mockResolvedValue({ done: true, value: undefined });
  return {
    close,
    [Symbol.asyncIterator]: () => ({ next, return: close }),
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it.each([5, Number.MAX_SAFE_INTEGER])(
  "times out, aborts and closes at a clamped %dms",
  async (timeoutMs) => {
    const first = Promise.withResolvers<IteratorResult<unknown>>();
    const source = createStream(() => first.promise);
    const abort = vi.fn();
    const onTimeout = vi.fn();
    const iterator = withFirstStreamEventTimeout(source, {
      provider: "local",
      timeoutMs,
      stage: "completions",
      abort,
      onTimeout,
    })[Symbol.asyncIterator]();
    const next = iterator.next().catch((error: unknown) => error);
    const clamped = Math.min(timeoutMs, MAX_TIMER_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(clamped);
    const error = await next;
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      name: "FirstStreamEventTimeoutError",
      message: expect.stringMatching(new RegExp(`completions.*within ${clamped}ms`)),
    });
    expect(onTimeout).toHaveBeenCalledWith(error);
    expect(abort).toHaveBeenCalledWith(error);
    expect(onTimeout).toHaveBeenCalledBefore(abort);
    expect(abort).toHaveBeenCalledBefore(source.close);
    expect(source.close).toHaveBeenCalledTimes(1);
    first.reject(new Error("late source failure"));
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  },
);

it("calls iterator return when the consumer closes after the first event", async () => {
  const source = createStream(async () => ({ done: false, value: "first" }));
  const iterator = withFirstStreamEventTimeout(source, { timeoutMs: 5 })[Symbol.asyncIterator]();
  await expect(iterator.next()).resolves.toEqual({ done: false, value: "first" });
  await iterator.return?.();
  expect(source.close).toHaveBeenCalledTimes(1);
});

it("closes unopened iterators without pulling the source", async () => {
  const source = createStream();
  const open = vi.fn(source[Symbol.asyncIterator]);
  const guarded = withFirstStreamEventTimeout({ [Symbol.asyncIterator]: open }, { timeoutMs: 5 });
  const returned = guarded[Symbol.asyncIterator]();
  await expect(returned.return?.(Promise.resolve("closed"))).resolves.toEqual({
    done: true,
    value: "closed",
  });
  await expect(returned.next()).resolves.toEqual({ done: true, value: undefined });
  const thrown = guarded[Symbol.asyncIterator]();
  const failure = new Error("consumer stopped");
  await expect(thrown.throw?.(failure)).rejects.toBe(failure);
  await expect(thrown.next()).resolves.toEqual({ done: true, value: undefined });
  expect(open).not.toHaveBeenCalled();
  expect(source.close).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("finishes an empty source without returning it or forwarding its completion value", async () => {
  const next = vi.fn(async () => ({ done: true, value: "source completion" }) as const);
  const source = createStream(next);
  const iterator = withFirstStreamEventTimeout(source, { timeoutMs: 5 })[Symbol.asyncIterator]();
  await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  expect(next).toHaveBeenCalledOnce();
  expect(source.close).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("serializes overlapping pulls and closes after the last queued pull", async () => {
  const first = Promise.withResolvers<IteratorResult<unknown>>();
  const second = Promise.withResolvers<IteratorResult<unknown>>();
  const readingSecond = Promise.withResolvers<void>();
  const next = vi
    .fn(() => {
      readingSecond.resolve();
      return second.promise;
    })
    .mockReturnValueOnce(first.promise);
  const source = createStream(next);
  source.close.mockReturnValueOnce(new Promise(() => {}));
  const iterator = withFirstStreamEventTimeout(source, { timeoutMs: 5 })[Symbol.asyncIterator]();
  const firstRead = iterator.next();
  const secondRead = iterator.next();
  const closing = iterator.return?.("consumer completion");
  const afterClose = iterator.next();
  expect(next).toHaveBeenCalledOnce();
  first.resolve({ done: false, value: "first" });
  await expect(firstRead).resolves.toEqual({ done: false, value: "first" });
  await readingSecond.promise;
  expect(source.close).not.toHaveBeenCalled();
  second.resolve({ done: false, value: "second" });
  await expect(secondRead).resolves.toEqual({ done: false, value: "second" });
  await expect(closing).resolves.toEqual({ done: true, value: "consumer completion" });
  await expect(afterClose).resolves.toEqual({ done: true, value: undefined });
  expect(next).toHaveBeenCalledTimes(2);
  expect(source.close).toHaveBeenCalledOnce();
});

it("closes an active source when a consumer throws", async () => {
  const source = createStream(async () => ({ done: false, value: "first" }));
  const iterator = withFirstStreamEventTimeout(source, { timeoutMs: 5 })[Symbol.asyncIterator]();
  await iterator.next();
  const failure = new Error("consumer stopped");
  await expect(iterator.throw?.(failure)).rejects.toBe(failure);
  await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  expect(source.close).toHaveBeenCalledOnce();
});

it("awaits yielded promises and closes on a rejected yielded promise", async () => {
  const failure = new Error("value failed");
  const first = Promise.resolve("first");
  vi.spyOn(first, "then").mockImplementation(() => {
    throw new Error("native promises do not call an overridden then");
  });
  const source = createStream(
    vi
      .fn<() => Promise<IteratorResult<unknown>>>(async () => ({
        done: false,
        value: Promise.reject(failure),
      }))
      .mockResolvedValueOnce({ done: false, value: first }),
  );
  const iterator = withFirstStreamEventTimeout(source, { timeoutMs: 5 })[Symbol.asyncIterator]();
  await expect(iterator.next()).resolves.toEqual({ done: false, value: "first" });
  await expect(iterator.next()).rejects.toBe(failure);
  await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  expect(source.close).toHaveBeenCalledOnce();
});

it("awaits a thenable value with its original receiver", async () => {
  const consume = vi.fn();
  function settle(this: unknown, resolve: (value: unknown) => void) {
    expect(this).toBe(value);
    resolve("resolved");
  }
  Object.defineProperty(settle, "bind", { value: undefined });
  const value = new Proxy(
    {},
    {
      get(target, prop, receiver) {
        if (prop === "then") {
          consume();
          return settle;
        }
        return Reflect.get(target, prop, receiver);
      },
    },
  );
  const source = createStream(async () => ({ done: false, value }));
  const iterator = withFirstStreamEventTimeout(source, { timeoutMs: 5 })[Symbol.asyncIterator]();
  await expect(iterator.next()).resolves.toEqual({ done: false, value: "resolved" });
  await iterator.return?.();
  expect(consume).toHaveBeenCalledOnce();
});

it("awaits later native pulls without reading their then property", async () => {
  const later = Promise.resolve<IteratorResult<string>>({ done: false, value: "later" });
  vi.spyOn(later, "then").mockImplementation(() => {
    throw new Error("native promises do not call an overridden then");
  });
  let started = false;
  const source = createStream(() => {
    if (started) {
      return later;
    }
    started = true;
    return Promise.resolve({ done: false, value: "first" });
  });
  const iterator = withFirstStreamEventTimeout(source, { timeoutMs: 5 })[Symbol.asyncIterator]();
  await iterator.next();
  await expect(iterator.next()).resolves.toEqual({ done: false, value: "later" });
  await iterator.return?.();
});

it("propagates a synchronous cleanup error over the original read failure", async () => {
  const failure = new Error("source failed");
  const cleanupFailure = new Error("cleanup failed");
  const source = createStream(() => Promise.reject(failure));
  source.close.mockImplementation(() => {
    throw cleanupFailure;
  });
  const iterator = withFirstStreamEventTimeout(source, { timeoutMs: 5 })[Symbol.asyncIterator]();
  await expect(iterator.next()).rejects.toBe(cleanupFailure);
  await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  expect(source.close).toHaveBeenCalledOnce();
});

it("propagates parent aborts through derived first-event signals", () => {
  const parent = new AbortController();
  const firstEventAbort = createFirstStreamEventAbortController(parent.signal);
  parent.abort("run-timeout");
  expect(firstEventAbort.signal.aborted).toBe(true);
  expect(firstEventAbort.signal.reason).toBe("run-timeout");
  firstEventAbort.dispose();
});

it("passes through events after the first event without adding inter-event timing", async () => {
  async function* delayedSecondEvent() {
    yield "first";
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    yield "second";
  }
  const iterator = withFirstStreamEventTimeout(delayedSecondEvent(), { timeoutMs: 5 })[
    Symbol.asyncIterator
  ]();
  await expect(iterator.next()).resolves.toEqual({ done: false, value: "first" });
  const second = iterator.next();
  await vi.advanceTimersByTimeAsync(50);
  await expect(second).resolves.toEqual({ done: false, value: "second" });
});

it("returns the original stream when disabled", () => {
  const stream = createStream();
  expect(withFirstStreamEventTimeout(stream, { timeoutMs: 0 })).toBe(stream);
  expect(withFirstStreamEventTimeout(stream, { timeoutMs: Number.NaN })).toBe(stream);
});

it.each([
  ["first", "throw"],
  ["first", "reject"],
  ["later", "throw"],
  ["later", "reject"],
])("closes and clears the deadline when a %s read fails by %s", async (position, mode) => {
  const failure = new Error("source failed");
  const next = vi.fn<() => Promise<IteratorResult<unknown>>>(() => {
    if (mode === "throw") {
      throw failure;
    }
    return Promise.reject(failure);
  });
  if (position === "later") {
    next.mockResolvedValueOnce({ done: false, value: "first" });
  }
  const source = createStream(next);
  source.close.mockRejectedValueOnce(new Error("cleanup failed"));
  const iterator = withFirstStreamEventTimeout(source, { timeoutMs: 5 })[Symbol.asyncIterator]();
  if (position === "later") {
    await iterator.next();
  }
  await expect(iterator.next()).rejects.toBe(failure);
  await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  expect(source.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it.skipIf(Boolean(process.versions.bun))(
  "adds only one continuation per steady-state pull",
  async () => {
    async function* source() {
      for (let index = 0; index < 100; index++) {
        yield { index };
      }
    }
    async function count(stream: AsyncIterable<{ index: number }>) {
      let continuations = 0;
      let received = 0;
      const stop = promiseHooks.onBefore(() => continuations++);
      try {
        for await (const event of stream) {
          received += event.index;
        }
      } finally {
        stop();
      }
      expect(received).toBe(4_950);
      return continuations;
    }
    const baseline = await count(source());
    const guarded = await count(withFirstStreamEventTimeout(source(), { timeoutMs: 5 }));
    expect(guarded - baseline).toBeLessThan(110);
    expect(vi.getTimerCount()).toBe(0);
  },
);
