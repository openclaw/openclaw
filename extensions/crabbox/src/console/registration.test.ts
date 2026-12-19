import type { OpenClawPluginToolFactory } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { expect, it, vi } from "vitest";
import { consoleTools } from "./catalog.js";
import { registerConsole } from "./register.js";

function capture(consoleConfig?: unknown) {
  const tools = new Map<string, OpenClawPluginToolFactory<2>>();
  const service = vi.fn();
  const method = vi.fn();
  const api = createTestPluginApi({
    id: "crabbox",
    pluginConfig: consoleConfig ? { console: consoleConfig } : {},
    registerTool(item, opts) {
      if (typeof item !== "function" && "contextVersion" in item && opts?.name) {
        tools.set(opts.name, item);
      }
    },
    registerService: service,
    registerGatewayMethod: method,
  });
  const ui = vi.spyOn(api.session.controls, "registerControlUiDescriptor");
  registerConsole(api);
  return { tools, service, method, ui };
}
it("keeps existing users off the host CLI until explicitly configured", () => {
  const { tools, service, method, ui } = capture();
  expect(tools.size).toBe(0);
  expect(service).not.toHaveBeenCalled();
  expect(method).not.toHaveBeenCalled();
  expect(ui).toHaveBeenCalledWith(
    expect.objectContaining({ surface: "widget", id: "fleet", requiredScopes: ["operator.read"] }),
  );
});
it("does not expose a new operator RPC or give sandboxed tools host access", () => {
  const { tools, service, method, ui } = capture({ mode: "observe" });
  expect([...tools.keys()]).toEqual(consoleTools.map((t) => t.name));
  expect(method).not.toHaveBeenCalled();
  expect(service).toHaveBeenCalledTimes(1);
  expect(ui).toHaveBeenCalledWith(
    expect.objectContaining({
      surface: "inline",
      id: "snapshot",
      version: 1,
      requiredScopes: ["operator.admin"],
    }),
  );
  const base = {
    sessionKey: "agent:main:one",
    sessionId: "one",
    agentId: "main",
    assertInvocationCurrent: vi.fn(),
  };
  for (const factory of tools.values()) {
    expect(factory.create({ ...base, senderIsOwner: false })).toBeNull();
    expect(factory.create({ ...base, senderIsOwner: true, sandboxed: true })).toBeNull();
    expect(factory.create({ ...base, senderIsOwner: true })).toMatchObject({ ownerOnly: true });
  }
});
