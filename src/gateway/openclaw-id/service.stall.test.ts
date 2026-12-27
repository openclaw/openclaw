import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import { linkedClaw } from "./openclaw-id.test-support.js";
import { createOpenClawIdService } from "./service.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("OpenClaw ID lifecycle with a stalled Discovery", () => {
  it("turns off while a publication request never finishes, and cancels it", async () => {
    const claw = await linkedClaw();
    await claw.authority.recordDiscovery({
      owner_account_id: "acct-owner",
      published_binding_seq: 1,
    });
    const cancelled: unknown[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async (_url, init) =>
        await new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => {
            cancelled.push(signal.reason);
            reject(new Error("aborted"));
          });
        }),
    );
    let config: GatewayOpenClawIdConfig = {
      enabled: true,
      relayUrl: "https://relay.example.test",
      discoveryUrl: "https://discovery.example.test",
    };
    const service = createOpenClawIdService({
      getConfig: () => config,
      getStateDir: () => claw.stateDir,
      getGatewayServer: () => undefined,
      log: { info: vi.fn(), warn: vi.fn() },
      createAuthority: async () => claw.authority,
    });
    service.bindEffects(async () => ({
      captureConnections: () => [],
      closeConnections: () => {},
      revokeDeviceTokens: async (tokens) => [...tokens],
    }));
    await service.reconcileRuntimePolicy();
    await vi.waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());

    config = { enabled: false };
    await service.reconcileRuntimePolicy();
    expect(service.status()).toEqual({ state: "off" });
    await vi.waitFor(() => expect(cancelled.length).toBeGreaterThan(0));
  }, 10_000);
});
