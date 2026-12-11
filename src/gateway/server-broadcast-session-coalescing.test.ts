import { expect, it, vi } from "vitest";
import { createSessionChangeCoalescer } from "./server-broadcast-session-coalescing.js";

it("coalesces only the latest cosmetic change per browser connection and session", () => {
  vi.useFakeTimers();
  try {
    const batch = createSessionChangeCoalescer();
    const send = vi.fn();
    const browser = {},
      secondBrowser = {};
    const info = (sessionKey: string, phase = "model") => ({ sessionKey, agentId: "main", phase });
    expect(batch.defer(browser, info("a"), () => send(1))).toBe(true);
    expect(batch.defer(browser, info("b"), () => send(2))).toBe(true);
    expect(batch.defer(secondBrowser, info("a"), () => send(3))).toBe(true);
    vi.advanceTimersByTime(900);
    expect(batch.defer(browser, info("a"), () => send(4))).toBe(true);
    expect(batch.defer(browser, info("b", "reset"), () => send(5))).toBe(false);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(send.mock.calls).toEqual([[4], [3]]);
  } finally {
    vi.useRealTimers();
  }
});
