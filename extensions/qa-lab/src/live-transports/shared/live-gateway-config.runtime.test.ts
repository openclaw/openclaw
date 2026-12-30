import { afterEach, describe, expect, it, vi } from "vitest";
import {
  patchLiveQaGatewayConfig,
  readLiveQaGatewayConfig,
  waitForLiveQaGatewayConfigApplied,
} from "./live-gateway-config.runtime.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("live QA gateway config", () => {
  it("requires both config and hash from config.get", async () => {
    const gateway = { call: vi.fn().mockResolvedValue({ config: {} }) };

    await expect(readLiveQaGatewayConfig(gateway)).rejects.toThrow(
      "requires config.get config and hash",
    );
  });

  it("waits for the active Gateway to apply the persisted config revision", async () => {
    vi.useFakeTimers();
    const waitForConfigRestartSettle = vi.fn();
    const call = vi
      .fn()
      .mockResolvedValueOnce({ config: { channels: {} }, hash: "current" })
      .mockResolvedValueOnce({ hash: "next" })
      .mockResolvedValueOnce({
        hash: "next",
        configRevisionHash: "runtime-next",
        appliedConfigHash: "runtime-current",
      })
      .mockResolvedValueOnce({
        hash: "next",
        configRevisionHash: "runtime-next",
        appliedConfigHash: "runtime-next",
      });

    const patching = patchLiveQaGatewayConfig({
      gateway: { call },
      patch: { channels: { slack: { enabled: true } } },
      replacePaths: ["channels.slack"],
      timeoutMs: 45_000,
      waitForConfigRestartSettle,
    });

    await vi.advanceTimersByTimeAsync(250);
    await patching;

    expect(call).toHaveBeenCalledTimes(4);
    expect(call).toHaveBeenNthCalledWith(
      2,
      "config.patch",
      {
        raw: JSON.stringify({ channels: { slack: { enabled: true } } }, null, 2),
        baseHash: "current",
        replacePaths: ["channels.slack"],
        restartDelayMs: 0,
      },
      { timeoutMs: 60_000 },
    );
    expect(waitForConfigRestartSettle).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("stops at the revision deadline (matching reply: %s)", async (matches) => {
    vi.useFakeTimers();
    const call = vi.fn(async () => {
      vi.advanceTimersByTime(100);
      return {
        hash: "next",
        configRevisionHash: "next",
        appliedConfigHash: matches ? "next" : "old",
      };
    });
    const deadline = Date.now() + 100;
    const applied = waitForLiveQaGatewayConfigApplied({
      gateway: { call },
      expectedHash: "next",
      timeoutMs: 100,
    });
    await Promise.all([
      expect(applied).rejects.toThrow("live QA config was not applied"),
      vi.runAllTimersAsync(),
    ]);
    expect(call).toHaveBeenCalledExactlyOnceWith("config.get", {}, { timeoutMs: 100 });
    expect(Date.now()).toBe(deadline);
  });

  it("does not wait for a no-op config patch", async () => {
    const waitForConfigRestartSettle = vi.fn();
    const call = vi
      .fn()
      .mockResolvedValueOnce({ config: { channels: {} }, hash: "current" })
      .mockResolvedValueOnce({ noop: true });

    await patchLiveQaGatewayConfig({
      gateway: { call },
      patch: { channels: { discord: { enabled: true } } },
      timeoutMs: 45_000,
      waitForConfigRestartSettle,
    });

    expect(waitForConfigRestartSettle).not.toHaveBeenCalled();
  });
});
