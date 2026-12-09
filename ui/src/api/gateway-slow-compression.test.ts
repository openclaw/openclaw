import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  readSlowCompressionHint,
  recordSlowCompressionSample,
} from "./gateway-slow-compression.ts";

const gateway = "wss://example.test:8537/ws";
beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

it("retains the hint across client instances only for the same secure gateway origin", () => {
  expect(readSlowCompressionHint(gateway, 1000)).toBe(false);
  recordSlowCompressionSample(gateway, true, 1000);
  expect(readSlowCompressionHint("wss://example.test:8537/another", 2000)).toBe(true);
  expect(readSlowCompressionHint("wss://example.test:8538/ws", 2000)).toBe(false);
  expect(readSlowCompressionHint("ws://example.test:8537/ws", 2000)).toBe(false);
});

it("expires after 30 minutes and refreshes on slow evidence", () => {
  recordSlowCompressionSample(gateway, true, 1000);
  const later = 1000 + 29 * 60_000;
  recordSlowCompressionSample(gateway, true, later);
  expect(readSlowCompressionHint(gateway, later + 30 * 60_000 - 1)).toBe(true);
  expect(readSlowCompressionHint(gateway, later + 30 * 60_000)).toBe(false);
});

it("clears after three consecutive fast samples; slow evidence resets the count", () => {
  recordSlowCompressionSample(gateway, true, 1000);
  for (const at of [2000, 3000]) recordSlowCompressionSample(gateway, false, at);
  recordSlowCompressionSample(gateway, true, 4000);
  for (const at of [5000, 6000]) recordSlowCompressionSample(gateway, false, at);
  expect(readSlowCompressionHint(gateway, 6000)).toBe(true);
  recordSlowCompressionSample(gateway, false, 7000);
  expect(readSlowCompressionHint(gateway, 7000)).toBe(false);
});
