import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startGatewayClientWhenEventLoopReady } from "./readiness.js";

describe("startGatewayClientWhenEventLoopReady", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it.each([
    [{}, 45_000],
    [{ preauthHandshakeTimeoutMs: 800 }, 800],
    [{ connectChallengeTimeoutMs: 500 }, 500],
    [{ env: { OPENCLAW_CONNECT_CHALLENGE_TIMEOUT_MS: "6000" } }, 6_000],
    [{ env: { OPENCLAW_HANDSHAKE_TIMEOUT_MS: "2000" }, preauthHandshakeTimeoutMs: 800 }, 2_000],
  ] as const)(
    "honors the client handshake deadline when the event loop stalls: %j",
    async (options, expected) => {
      vi.stubEnv("OPENCLAW_TIMEOUTS", '{"gateway-client.handshake":45000}');
      const client = { start: vi.fn() };
      const completed = vi.fn();
      const readiness = startGatewayClientWhenEventLoopReady(client, {
        clientOptions: { env: {}, ...options },
      });
      void readiness.then(completed);

      vi.setSystemTime(Date.now() + expected - 2);
      await vi.advanceTimersByTimeAsync(1);
      expect(completed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(completed).toHaveBeenCalledExactlyOnceWith({
        ready: false,
        aborted: false,
        elapsedMs: expected,
        checks: 2,
        maxDriftMs: expected - 2,
      });
      expect(client.start).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("starts the client only after the event loop is responsive", async () => {
    const client = { start: vi.fn() };

    const promise = startGatewayClientWhenEventLoopReady(client, { timeoutMs: 100 });

    await vi.advanceTimersByTimeAsync(1);
    expect(client.start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const readiness = await promise;
    expect(readiness.ready).toBe(true);
    expect(readiness.aborted).toBe(false);

    expect(client.start).toHaveBeenCalledTimes(1);
  });

  it("does not start the client after an aborted readiness wait", async () => {
    const client = { start: vi.fn() };
    const controller = new AbortController();

    const promise = startGatewayClientWhenEventLoopReady(client, {
      timeoutMs: 100,
      signal: controller.signal,
    });
    controller.abort();

    const readiness = await promise;
    expect(readiness.ready).toBe(false);
    expect(readiness.aborted).toBe(true);
    expect(client.start).not.toHaveBeenCalled();
  });
});
