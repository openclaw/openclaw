/* @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import {
  rememberMessageSearchPassage,
  takeMessageSearchPassage,
} from "./message-search-passage.ts";

afterEach(() => {
  rememberMessageSearchPassage("/", "");
  vi.useRealTimers();
});

it("consumes a term once only for the exact destination", () => {
  const href = new URL("/chat?message=1&transcript=one#hit=entry", window.location.href).href;
  rememberMessageSearchPassage(href, " private words ");
  expect(takeMessageSearchPassage(href)).toBe("private words");
  expect(takeMessageSearchPassage(href)).toBeUndefined();
  rememberMessageSearchPassage(href, "different");
  expect(
    takeMessageSearchPassage(href.replace("transcript=one", "transcript=two")),
  ).toBeUndefined();
  expect(takeMessageSearchPassage(href)).toBeUndefined();
});

it("replaces and expires pending terms", () => {
  vi.useFakeTimers();
  const href = new URL("/chat?message=1", window.location.href).href;
  rememberMessageSearchPassage(href, "old");
  vi.advanceTimersByTime(20_000);
  rememberMessageSearchPassage(href, "new");
  vi.advanceTimersByTime(11_000);
  expect(takeMessageSearchPassage(href)).toBe("new");
  rememberMessageSearchPassage(href, "temporary");
  vi.advanceTimersByTime(30_000);
  expect(takeMessageSearchPassage(href)).toBeUndefined();
});
