import { expect, it, vi } from "vitest";

it("shares request authority with bundled module instances and restores it on exit", async () => {
  const first = await import("./operator-tool-gateway-authority.js");
  vi.resetModules();
  const second = await import("./operator-tool-gateway-authority.js");
  const authority = { scopes: ["operator.write"], signal: new AbortController().signal };
  await first.runWithOperatorToolGatewayAuthority(authority, async () => {
    await Promise.resolve();
    expect(second.readOperatorToolGatewayAuthority()).toBe(authority);
    await second.runOutsideOperatorToolGatewayAuthority(async () => {
      await Promise.resolve();
      expect(first.readOperatorToolGatewayAuthority()).toBeUndefined();
    });
    expect(second.readOperatorToolGatewayAuthority()).toBe(authority);
  });
  expect(second.readOperatorToolGatewayAuthority()).toBeUndefined();
});
