import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  OPENAI_COMPATIBLE_SSE_KEEPALIVE_INTERVAL_MS,
  startOpenAiCompatibleStream,
} from "./openai-compatible-http.js";

const INTERVAL = OPENAI_COMPATIBLE_SSE_KEEPALIVE_INTERVAL_MS;

type FakeResponse = EventEmitter & {
  write: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  destroyed: boolean;
  writableEnded: boolean;
  writableNeedDrain: boolean;
};

function createFakeResponse(): FakeResponse {
  return Object.assign(new EventEmitter(), {
    write: vi.fn(() => true),
    end: vi.fn(),
    destroyed: false,
    writableEnded: false,
    writableNeedDrain: false,
  });
}

function start(
  res: FakeResponse,
  run: () => Promise<unknown>,
  signal = new AbortController().signal,
) {
  startOpenAiCompatibleStream({
    protocol: "chat",
    res: res as unknown as ServerResponse,
    runId: `keepalive-${Math.random()}`,
    signal,
    constraint: undefined,
    run,
    writeDelta: () => {},
    complete: () => {},
    fail: () => {},
  });
}

function keepalives(res: FakeResponse) {
  return res.write.mock.calls.filter(([chunk]) => chunk === ": keepalive\n\n").length;
}

describe("OpenAI-compatible SSE keepalive", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes one comment per interval while the run is silent", () => {
    const res = createFakeResponse();
    const run = createDeferred<unknown>();
    start(res, () => run.promise);
    vi.advanceTimersByTime(INTERVAL - 1);
    expect(keepalives(res)).toBe(0);
    vi.advanceTimersByTime(1);
    expect(keepalives(res)).toBe(1);
    vi.advanceTimersByTime(INTERVAL * 2);
    expect(keepalives(res)).toBe(3);
    run.resolve(undefined);
  });

  it("skips ticks while the response needs a drain, then resumes", () => {
    const res = createFakeResponse();
    const run = createDeferred<unknown>();
    start(res, () => run.promise);
    res.writableNeedDrain = true;
    vi.advanceTimersByTime(INTERVAL * 3);
    expect(keepalives(res)).toBe(0);
    res.writableNeedDrain = false;
    vi.advanceTimersByTime(INTERVAL);
    expect(keepalives(res)).toBe(1);
    run.resolve(undefined);
  });

  it.each([
    ["destroyed", { destroyed: true }],
    ["already ended", { writableEnded: true }],
  ])("does not write to a response that is %s", (_name, state) => {
    const res = createFakeResponse();
    const run = createDeferred<unknown>();
    start(res, () => run.promise);
    Object.assign(res, state);
    vi.advanceTimersByTime(INTERVAL * 2);
    expect(res.write).not.toHaveBeenCalled();
    run.resolve(undefined);
  });

  it("stops after the request is aborted", () => {
    const res = createFakeResponse();
    const run = createDeferred<unknown>();
    const abort = new AbortController();
    start(res, () => run.promise, abort.signal);
    expect(vi.getTimerCount()).toBe(1);
    abort.abort();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(INTERVAL * 2);
    expect(keepalives(res)).toBe(0);
    run.resolve(undefined);
  });

  it("stops when the run fails", async () => {
    const res = createFakeResponse();
    const run = createDeferred<unknown>();
    start(res, () => run.promise);
    vi.advanceTimersByTime(INTERVAL);
    run.reject(new Error("boom"));
    await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
    const before = keepalives(res);
    vi.advanceTimersByTime(INTERVAL * 2);
    expect(keepalives(res)).toBe(before);
  });

  it("does not start a timer when the request is already aborted", () => {
    const res = createFakeResponse();
    const abort = new AbortController();
    abort.abort();
    start(res, () => Promise.resolve(undefined), abort.signal);
    expect(vi.getTimerCount()).toBe(0);
  });
});
