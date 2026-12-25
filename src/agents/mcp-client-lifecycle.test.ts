import { describe, expect, it, vi } from "vitest";
import { disposeMcpClient } from "./mcp-client-lifecycle.js";

type DisposeSession = Parameters<typeof disposeMcpClient>[0];

function session(overrides: {
  terminateSession?: () => Promise<void>;
  closeTransport?: () => Promise<void>;
  closeClient?: () => Promise<void>;
  transportType?: "stdio" | "sse" | "streamable-http";
}): DisposeSession {
  const transport = {
    close: overrides.closeTransport ?? (async () => {}),
    ...(overrides.terminateSession ? { terminateSession: overrides.terminateSession } : {}),
  };
  return {
    client: { close: overrides.closeClient ?? (async () => {}) },
    transport,
    transportType: overrides.transportType ?? "streamable-http",
  } as unknown as DisposeSession;
}

function never(): Promise<void> {
  return new Promise<void>(() => {});
}

describe("disposeMcpClient", () => {
  it("confirms local closure when a streamable-HTTP server holds the session DELETE", async () => {
    const closeTransport = vi.fn(async () => {});
    const closeClient = vi.fn(async () => {});
    const outcome = await disposeMcpClient(
      session({ terminateSession: never, closeTransport, closeClient }),
      50,
    );
    // A held DELETE is server-side cleanup that never confirms; it must not keep the local
    // close from confirming, or an idle HTTP runtime looks like a failed teardown forever.
    expect(outcome).toBe("closed");
    expect(closeTransport).toHaveBeenCalledOnce();
    expect(closeClient).toHaveBeenCalledOnce();
  });

  it("confirms closure when the remote termination rejects", async () => {
    const outcome = await disposeMcpClient(
      session({
        terminateSession: async () => {
          throw new Error("session termination refused");
        },
      }),
      50,
    );
    expect(outcome).toBe("closed");
  });

  it("keeps the uncertain outcome when the local client close stalls", async () => {
    const outcome = await disposeMcpClient(
      session({ terminateSession: async () => {}, closeClient: never }),
      50,
    );
    // Uncertain local closure is the case that must still stop a replay: keep it.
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
