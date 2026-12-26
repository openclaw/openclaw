import { readGatewayToolOperatorScopes } from "openclaw/plugin-sdk/agent-harness-runtime";
import type {
  OpenClawPluginApi,
  OpenClawPluginServiceContextV3,
  OpenClawPluginToolFactory,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  createTestPluginApi,
  createTestPluginServiceScheduler,
} from "openclaw/plugin-sdk/plugin-test-api";
import type {
  PluginHookBeforeToolCallEvent,
  PluginHookBeforeToolCallResult,
  PluginHookToolContext,
} from "openclaw/plugin-sdk/types";
import { afterEach, assert, expect, it, vi } from "vitest";
import { consoleTools } from "./catalog.js";
import { runCli } from "./process.js";
import { registerConsole } from "./register.js";

vi.mock("openclaw/plugin-sdk/agent-harness-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/agent-harness-runtime")>()),
  readGatewayToolOperatorScopes: vi.fn(),
}));
vi.mock("./process.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./process.js")>()),
  runCli: vi.fn(),
}));

afterEach(() => {
  vi.mocked(readGatewayToolOperatorScopes).mockReset();
  vi.mocked(runCli).mockReset();
  vi.unstubAllGlobals();
});

type BeforeToolCall = (
  event: PluginHookBeforeToolCallEvent,
  context: PluginHookToolContext,
) => void | PluginHookBeforeToolCallResult | Promise<void | PluginHookBeforeToolCallResult>;

function capture(consoleConfig?: unknown) {
  const tools = new Map<string, OpenClawPluginToolFactory<2>>();
  const service = vi.fn<OpenClawPluginApi["registerService"]>();
  let beforeToolCall: BeforeToolCall | undefined;
  const method = vi.fn();
  const api = createTestPluginApi({
    id: "crabbox",
    pluginConfig: consoleConfig ? { console: consoleConfig } : {},
    registerTool(item, opts) {
      if (typeof item !== "function" && "contextVersion" in item && opts?.name) {
        tools.set(opts.name, item);
      }
    },
    on(name, handler) {
      if (name === "before_tool_call") {
        beforeToolCall = handler as BeforeToolCall;
      }
    },
    registerService: service,
    registerGatewayMethod: method,
  });
  const ui = vi.spyOn(api.session.controls, "registerControlUiDescriptor");
  registerConsole(api);
  return { tools, service, method, ui, api, beforeToolCall };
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

it.each(["cli", "coordinator"] as const)(
  "requires the admitted console scope before %s preparation or execution",
  async (transport) => {
    const cli = vi.mocked(runCli).mockResolvedValue({
      ok: true,
      state: "succeeded",
      code: 0,
      stdout: "local-version",
      stderr: "",
      durationMs: 0,
      droppedBytes: 0,
    });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ identity: "test" }));
    vi.stubGlobal("fetch", fetch);
    const target = { agentId: "main", sessionKey: "agent:main:dashboard:one", sessionId: "one" };
    const context = { ...target, assertInvocationCurrent() {} };
    const setup = async (access: "owner" | "write") => {
      const registered = capture({
        mode: "review",
        access,
        transport,
        binary: process.execPath,
        workspace: process.cwd(),
        coordinator: { url: "https://coordinator.example.test", token: "synthetic-token" },
      });
      const service = registered.service.mock.calls[0]?.[0];
      assert(service?.apiVersion === 3);
      const scheduler = createTestPluginServiceScheduler();
      const serviceContext: OpenClawPluginServiceContextV3 = {
        config: {},
        stateDir: process.cwd(),
        logger: registered.api.logger,
        scheduler,
        sessionWork: {
          version: 1,
          admit: async () => ({ recoverable: true, target }),
          withCurrent: (_, work) => work({ target, signal: scheduler.signal, assertCurrent() {} }),
          run: async (_, work) => ({
            status: "completed",
            value: await work({ target, signal: scheduler.signal, assertCurrent() {} }),
          }),
        },
      };
      await service.start(serviceContext);
      const tool = registered.tools
        .get("crabbox_fleet")
        ?.create({ ...context, senderIsOwner: true });
      assert(tool && !Array.isArray(tool));
      const hook = registered.beforeToolCall;
      assert(hook);
      return {
        tool,
        hook,
        close: async () => {
          await service.stop?.(serviceContext);
          await scheduler.stop();
        },
      };
    };
    const scopes = vi.mocked(readGatewayToolOperatorScopes);
    const writer = await setup("write");
    const action = transport === "cli" ? "version" : "whoami";
    const invoke = () => writer.tool.execute("read", { action });
    try {
      for (const denied of [
        undefined,
        [],
        ["operator.read"],
        ["operator.sessions.read", "operator.sessions.write"],
      ]) {
        scopes.mockReturnValue(denied);
        expect(
          await writer.hook(
            {
              toolName: "crabbox_lease",
              toolCallId: "cleanup",
              params: { action: "cleanup", dryRun: false },
            },
            { ...target, toolName: "crabbox_lease" },
          ),
        ).toMatchObject({ block: true, blockReason: expect.stringContaining("operator.write") });
        expect(await invoke()).toMatchObject({
          details: { ok: false, error: expect.stringContaining("operator.write") },
        });
      }
      expect(cli).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      for (const allowed of [["operator.write"], ["operator.admin"]]) {
        scopes.mockReturnValue(allowed);
        expect(
          await writer.hook(
            { toolName: "crabbox_fleet", params: { action } },
            { ...target, toolName: "crabbox_fleet" },
          ),
        ).toBeUndefined();
        expect(await invoke()).toMatchObject({ details: { ok: true } });
      }
      expect(transport === "cli" ? cli : fetch).toHaveBeenCalledTimes(2);
      scopes.mockReturnValue(["operator.sessions.write"]);
      expect(await invoke()).toMatchObject({ details: { ok: false } });
      expect(transport === "cli" ? cli : fetch).toHaveBeenCalledTimes(2);
    } finally {
      await writer.close();
    }
    const owner = await setup("owner");
    try {
      scopes.mockReturnValue(["operator.write"]);
      expect(await owner.tool.execute("read", { action })).toMatchObject({
        details: { ok: false, error: expect.stringContaining("operator.admin") },
      });
      scopes.mockReturnValue(["operator.admin"]);
      expect(await owner.tool.execute("read", { action })).toMatchObject({ details: { ok: true } });
    } finally {
      await owner.close();
    }
  },
);
