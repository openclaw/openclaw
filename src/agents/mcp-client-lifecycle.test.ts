import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import * as logger from "../logger.js";
import { disposeMcpClient } from "./mcp-client-lifecycle.js";

type DisposeSession = Parameters<typeof disposeMcpClient>[0];

function session(overrides: {
  terminateSession?: () => Promise<void>;
  closeTransport?: () => Promise<void>;
  closeClient?: () => Promise<void>;
  transportType?: "stdio" | "sse" | "streamable-http";
}): DisposeSession {
  const transport = {
    start: async () => {},
    send: async () => {},
    close: overrides.closeTransport ?? (async () => {}),
    ...(overrides.terminateSession ? { terminateSession: overrides.terminateSession } : {}),
  };
  return {
    client: { close: overrides.closeClient ?? (async () => {}) },
    transport,
    transportType: overrides.transportType ?? "streamable-http",
  };
}

function never(): Promise<void> {
  return new Promise<void>(() => {});
}

describe("disposeMcpClient", () => {
  it("confirms local closure when a streamable-HTTP server holds the session DELETE", async () => {
    const termination = createDeferred();
    const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const closeTransport = vi.fn(async () => {});
    const closeClient = vi.fn(async () => {});
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const terminateSession = vi.fn(() => termination.promise);
    const pending = disposeMcpClient(
      session({ terminateSession, closeTransport, closeClient }),
      1_400,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(closeTransport).toHaveBeenCalledOnce();
    expect(closeClient).toHaveBeenCalledOnce();
    expect(terminateSession).toHaveBeenCalledBefore(closeTransport);
    expect(closeTransport).toHaveBeenCalledBefore(closeClient);
    await vi.advanceTimersByTimeAsync(1_399);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await pending;
    expect(outcome).toBe("closed");
    expect(closeTransport).toHaveBeenCalledOnce();
    expect(closeClient).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("did not settle in time"));
    termination.reject(new Error("remote termination deadline expired"));
    await vi.advanceTimersByTimeAsync(0);
    await expect(termination.promise).rejects.toThrow("remote termination deadline expired");
    expect(warn).toHaveBeenCalledOnce();
  });

  it("confirms closure when the remote termination rejects", async () => {
    const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const outcome = await disposeMcpClient(
      session({
        terminateSession: async () => {
          throw new Error("session termination refused");
        },
      }),
      50,
    );
    expect(outcome).toBe("closed");
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("was not confirmed"));
  });

  it("keeps the uncertain outcome when the local client close stalls", async () => {
    const outcome = await disposeMcpClient(
      session({ terminateSession: async () => {}, closeClient: never }),
      50,
    );
    expect(outcome).toBe("uncertain");
  });

  it("keeps the uncertain outcome when a stdio transport close fails", async () => {
    const outcome = await disposeMcpClient(
      session({
        transportType: "stdio",
        closeTransport: async () => {
          throw new Error("stdio close failed");
        },
      }),
      50,
    );
    expect(outcome).toBe("uncertain");
  });
});
