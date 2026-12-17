import { afterEach, expect, it, vi } from "vitest";
import { evaluateBrowserFunction } from "./page-function-runtime.js";

afterEach(() => {
  vi.useRealTimers();
});

it("clears the page timeout when an async evaluation settles", async () => {
  vi.useFakeTimers();
  const evaluate = (fnSource: string) => evaluateBrowserFunction({ fnSource, timeoutMs: 1_000 });

  await expect(evaluate("async () => 42")).resolves.toBe(42);
  await expect(evaluate("async () => { throw new Error('page error'); }")).rejects.toThrow(
    "page error",
  );
  expect(vi.getTimerCount()).toBe(0);
});

it("times out a pending evaluation", async () => {
  vi.useFakeTimers();
  const result = evaluateBrowserFunction({
    fnSource: "() => new Promise(() => {})",
    timeoutMs: 50,
  });
  const rejected = expect(result).rejects.toThrow("evaluate timed out after 50ms");
  vi.advanceTimersByTime(50);
  await rejected;
});
