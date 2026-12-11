import { expect, it, vi } from "vitest";
import type { GatewayBrowserClient, GatewayHelloOk } from "../../api/gateway.ts";
import { createGatewayHarness } from "./config-test-harness.ts";
import { createRuntimeConfigCapability } from "./runtime-config-capability.ts";

it("reconnects the display snapshot only after exact server confirmation in the same boot, applied revision, and authority", async () => {
  const validator = "a".repeat(43);
  const original = {
    valid: true,
    hash: "saved",
    configRevisionHash: "applied",
    appliedConfigHash: "applied",
    runtimeConfig: {},
  };
  const read = vi.fn(async (_method: string, params: { ifResponse?: string }): Promise<unknown> =>
    params.ifResponse === undefined ? original : { validator, value: original },
  );
  function hello(
    bootId = "first",
    appliedConfigHash = "applied",
    recoveryScope = "owner",
  ): GatewayHelloOk {
    return {
      type: "hello-ok",
      protocol: 4,
      server: { bootId },
      snapshot: { appliedConfigHash },
      features: { capabilities: ["conditional-gateway-read"] },
      auth: { role: "operator", scopes: ["operator.read"], recoveryScope },
    };
  }
  const greeting = hello();
  const client = {
    request: read,
    auth: greeting.auth,
    gatewayUrl: "ws://gateway.test",
  } as unknown as GatewayBrowserClient;
  const { gateway, publish } = createGatewayHarness(client);
  publish(true, client, greeting);
  // The production shell owns admission following profile resolution. The bootstrap
  // option leaves these admissions under the caller's control in this fixture.
  const config = createRuntimeConfigCapability(gateway, {
    current: () => null,
    subscribe: () => () => undefined,
  });
  try {
    await config.ensureDisplayLoaded();
    expect(read).toHaveBeenLastCalledWith("config.get", { ifResponse: "" });
    expect(config.state.configSnapshot).toBe(original);
    publish(false);
    expect(config.state.configSnapshot).toBeNull();

    publish(true, client, hello());
    const confirmed = Promise.withResolvers<{ validator: string; unchanged: true }>();
    read.mockReturnValueOnce(confirmed.promise);
    const pending = config.ensureDisplayLoaded();
    expect(read).toHaveBeenLastCalledWith("config.get", { ifResponse: validator });
    expect(config.state.configSnapshot).toBeNull();
    confirmed.resolve({ validator, unchanged: true });
    await pending;
    expect(config.state.configSnapshot).toBe(original);

    for (const changed of [
      hello("second"),
      hello("second", "different-applied"),
      hello("second", "different-applied", "another-owner"),
    ]) {
      publish(false);
      publish(true, client, changed);
      await config.ensureDisplayLoaded();
      expect(read).toHaveBeenLastCalledWith("config.get", { ifResponse: "" });
    }

    await config.ensureLoaded();
    publish(false);
    read.mockClear();
    publish(true, client, hello("second", "different-applied", "another-owner"));
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith("config.get", {}));
  } finally {
    config.dispose();
  }
});
