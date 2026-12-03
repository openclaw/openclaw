import { expect, it, vi } from "vitest";
import type { GatewayRequestContext } from "../gateway/server-methods/types.js";
import { bindPluginGatewayAccessPolicy } from "./gateway-access-policy-registration.js";
import type {
  GatewayAccessGrantTerminationResult,
  PluginGatewayAccessPolicyV2,
} from "./gateway-access-policy.types.js";
import { createOwnedTestInstance } from "./plugin-instance.test-support.js";
const stop = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<GatewayAccessGrantTerminationResult>>(),
);
// mock-isolation: the deadline test must control settlement without touching process owners.
vi.mock("../gateway/chat-abort-stop-work.js", () => ({ stopWorkStartedBy: stop }));

it("bounds exact-grant Stop without retrying or widening the producer", async () => {
  vi.useFakeTimers();
  try {
    const instance = createOwnedTestInstance("producer-A");
    const warn = vi.fn();
    const context = { logGateway: { warn } } as unknown as GatewayRequestContext;
    let lifetime!: Parameters<PluginGatewayAccessPolicyV2["bindLifetime"]>[0];
    bindPluginGatewayAccessPolicy(
      {
        version: 2,
        bindLifetime: (value) => {
          lifetime = value;
        },
        authorize: () => undefined,
      },
      instance,
      () => context,
    );
    const pending = Promise.withResolvers<GatewayAccessGrantTerminationResult>();
    stop.mockReturnValueOnce(pending.promise);
    const outcome = lifetime.terminateGrant("grant-A");
    await vi.advanceTimersByTimeAsync(30_001);
    await expect(outcome).resolves.toEqual({ status: "unconfirmed" });
    expect(stop).toHaveBeenCalledExactlyOnceWith(context, {
      gatewayAccessGrant: { pluginId: "producer-A", grantId: "grant-A" },
      stopReason: "access-removed",
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("unconfirmed"));
    pending.resolve({ status: "stopped" });
    await vi.advanceTimersByTimeAsync(1);
    expect(stop).toHaveBeenCalledTimes(1);
    await instance.dispose();
    expect(() => lifetime.terminateGrant("grant-B")).toThrow("reloaded or disabled");
  } finally {
    vi.useRealTimers();
  }
});
