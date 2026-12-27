import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { expect, it, vi } from "vitest";
import { readUpgradeErrorBody } from "./client-upgrade-error.js";

it.each([20, 1500])("stops reading a stalled upgrade response at %ims", async (timeoutMs) => {
  vi.useFakeTimers();
  vi.stubEnv(
    "OPENCLAW_TIMEOUTS",
    JSON.stringify({ "gateway-client.upgrade-error-body": timeoutMs }),
  );
  const response = new IncomingMessage(new Socket());
  try {
    const body = readUpgradeErrorBody(response);
    response.emit("data", "partial");
    await vi.advanceTimersByTimeAsync(timeoutMs - 1);
    expect(response.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(response.destroyed).toBe(true);
    await expect(body).resolves.toBe("partial");
  } finally {
    response.destroy();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  }
});
