import { expect, it, vi } from "vitest";

it("shares the admitted caller across source and bundled runtime module instances", async () => {
  const first = await import("./gateway-caller-context-state.js");
  vi.resetModules();
  const second = await import("./gateway-caller-context-state.js");
  const caller = { agentId: "main", sessionKey: "agent:main:dashboard:test" };
  const storage = first.createGatewayToolCallerStorage();
  await storage.run(caller, async () => {
    await Promise.resolve();
    expect(second.getGatewayToolCallerModelSource()).toBe(caller);
  });
  expect(second.getGatewayToolCallerModelSource()).toBeUndefined();
});
