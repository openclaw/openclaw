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

it("defaults console access to strict owner-only outside sandboxes", () => {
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
    sessionKey: "agent:main:dashboard:one",
    sessionId: "one",
    agentId: "main",
    assertInvocationCurrent: vi.fn(),
  };
  for (const factory of tools.values()) {
    expect(factory.create({ ...base, senderIsOwner: false })).toBeNull();
    expect(factory.create({ ...base, senderIsOwner: false, messageChannel: "webchat" })).toBeNull();
    expect(factory.create({ ...base, senderIsOwner: true, sandboxed: true })).toBeNull();
    expect(factory.create({ ...base, senderIsOwner: true })).toMatchObject({ ownerOnly: true });
  }
});

it("allows unsandboxed operator.write dashboard/main webchat sessions when access is write and denies cron, hooks, subagents, and external channels", () => {
  const { tools, ui } = capture({ mode: "observe", access: "write" });
  expect(ui).toHaveBeenCalledWith(
    expect.objectContaining({
      surface: "inline",
      id: "snapshot",
      version: 1,
      requiredScopes: ["operator.write"],
    }),
  );
  const dashboard = {
    sessionKey: "agent:roboclaw:dashboard:abc-123",
    sessionId: "abc-123",
    agentId: "roboclaw",
    assertInvocationCurrent: vi.fn(),
  };
  for (const factory of tools.values()) {
    expect(factory.create({ ...dashboard, senderIsOwner: false })).not.toBeNull();
    expect(
      factory.create({ ...dashboard, senderIsOwner: false, messageChannel: "webchat" }),
    ).not.toBeNull();
    expect(
      factory.create({
        ...dashboard,
        sessionKey: "agent:main:main",
        senderIsOwner: false,
        messageChannel: "webchat",
      }),
    ).not.toBeNull();
    expect(
      factory.create({ ...dashboard, senderIsOwner: false, messageChannel: "telegram" }),
    ).toBeNull();
    expect(
      factory.create({ ...dashboard, sessionKey: "agent:main:cron:job-1", senderIsOwner: false }),
    ).toBeNull();
    expect(
      factory.create({ ...dashboard, sessionKey: "agent:main:hook:ingress", senderIsOwner: false }),
    ).toBeNull();
    expect(
      factory.create({
        ...dashboard,
        sessionKey: "agent:main:subagent:child-1",
        senderIsOwner: false,
      }),
    ).toBeNull();
    expect(
      factory.create({ ...dashboard, sessionKey: "agent:main:one", senderIsOwner: false }),
    ).toBeNull();
    expect(
      factory.create({ ...dashboard, senderIsOwner: true, messageChannel: "telegram" }),
    ).not.toBeNull();
    expect(factory.create({ ...dashboard, senderIsOwner: false, sandboxed: true })).toBeNull();
    expect(factory.create({ ...dashboard, senderIsOwner: false })).not.toHaveProperty(
      "ownerOnly",
      true,
    );
  }
});
