import { beforeEach, describe, expect, it, vi } from "vitest";
import { withSessionMcpCallerAuthority } from "../agents/agent-bundle-mcp-request-context.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import type { SessionToolOverrides } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as logger from "../logger.js";
import { createPluginToolAllowlist } from "../plugins/tool-grant-allowlist.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { resolveGatewayScopedTools } from "./tool-resolution.js";
import { withToolsInvokeTestState } from "./tools-invoke-http.test-support.js";
import { invokeGatewayTool } from "./tools-invoke-shared.js";

const runtime = vi.hoisted(() => ({
  cfg: {} as OpenClawConfig,
  coreExecute: vi.fn(async () => ({ core: true })),
  mcpExecute: vi.fn(async () => ({ content: [{ type: "text", text: "meetings" }] })),
  diagnostics: undefined as { serverName: string; message: string }[] | undefined,
  acquire: vi.fn(),
  materialize: vi.fn(),
  retire: vi.fn(async () => true),
  disposeMaterialized: vi.fn(async () => undefined),
  pluginToolNames: [] as string[],
  optionalToolNames: [] as string[],
}));

// mock-isolation: Each case supplies its own runtime config without touching disk state.
vi.mock("../config/config.js", () => ({ getRuntimeConfig: () => runtime.cfg }));
// mock-isolation: Same isolated config for readers that import the IO owner directly.
vi.mock("../config/io.js", () => ({ getRuntimeConfig: () => runtime.cfg }));
// mock-isolation: Inert tools use the production plugin opt-in matcher.
vi.mock("../agents/openclaw-tools.js", () => ({
  createOpenClawToolsAsync: async (options?: { pluginToolAllowlist?: string[] }) => [
    { name: "session_status", parameters: { type: "object" }, execute: runtime.coreExecute },
    ...runtime.pluginToolNames
      .filter((name) => {
        const allowlist = createPluginToolAllowlist(options?.pluginToolAllowlist);
        return (
          (!runtime.optionalToolNames.includes(name) && allowlist.includesDefaults) ||
          allowlist.allowsTool("collide", name)
        );
      })
      .map((name) => {
        const tool = { name, parameters: { type: "object" }, execute: runtime.coreExecute };
        setPluginToolMeta(tool as unknown as AnyAgentTool, {
          pluginId: "collide",
          optional: runtime.optionalToolNames.includes(name),
        });
        return tool;
      }),
  ],
}));
// mock-isolation: Hooks pass arguments through so policy, not hooks, decides each case.
vi.mock("../agents/agent-tools.before-tool-call.js", () => ({
  runBeforeToolCallHook: async ({ params }: { params: Record<string, unknown> }) => ({
    blocked: false,
    params,
  }),
}));
// mock-isolation: No MCP transport; the fixture stands in for a connected server's catalog.
vi.mock("../agents/agent-bundle-mcp-tools.js", () => ({
  acquireSessionMcpRuntime: runtime.acquire,
  materializeBundleMcpToolsForRun: runtime.materialize,
  retireSessionMcpRuntime: runtime.retire,
}));

function createMcpTool(toolName: string, name = `granola__${toolName}`): AnyAgentTool {
  const tool = {
    name,
    label: toolName,
    description: toolName,
    parameters: { type: "object", properties: {} },
    execute: runtime.mcpExecute,
  } as unknown as AnyAgentTool;
  setPluginToolMeta(tool, {
    pluginId: "bundle-mcp",
    optional: false,
    mcp: { serverName: "granola", safeServerName: "granola", toolName, operation: "tool" },
  });
  return tool;
}

const sessionKey = "agent:main:dashboard:mcp-overrides";

const invoke = (
  name: string,
  options: { sessionKey?: string; signal?: AbortSignal; senderIsOwner?: boolean } = {},
) =>
  invokeGatewayTool({
    cfg: runtime.cfg,
    input: { name, args: { limit: 3 }, ...(options.sessionKey ? { sessionKey } : {}) },
    senderIsOwner: options.senderIsOwner ?? true,
    toolCallIdPrefix: "rpc",
    signal: options.signal,
  });

const storeOverrides = async (toolOverrides: SessionToolOverrides | undefined) =>
  await upsertSessionEntryCore(
    { agentId: "main", sessionKey },
    { sessionId: "mcp-overrides", updatedAt: Date.now(), toolOverrides },
  );

beforeEach(() => {
  vi.clearAllMocks();
  runtime.diagnostics = undefined;
  runtime.pluginToolNames = [];
  runtime.optionalToolNames = [];
  runtime.cfg = {
    agents: { entries: { main: {} } },
    mcp: {
      servers: {
        granola: { url: "https://mcp.example.test/mcp" },
        other: { url: "https://other.example.test/mcp" },
      },
    },
  } as OpenClawConfig;
  runtime.acquire.mockImplementation(async () => ({ runtime: {} }));
  runtime.materialize.mockImplementation(async () => ({
    tools: runtime.diagnostics ? [] : [createMcpTool("list_meetings")],
    diagnostics: runtime.diagnostics,
    dispose: runtime.disposeMaterialized,
  }));
});

describe("tools.invoke configured MCP tools", () => {
  it.each([false, true])("does not grant a requested name (owner=%s)", async (senderIsOwner) => {
    await withToolsInvokeTestState({ label: "mcp-invoke-profile" }, async () => {
      runtime.cfg = { ...runtime.cfg, tools: { profile: "minimal" } };
      runtime.pluginToolNames = ["optional_plugin_tool"];
      runtime.optionalToolNames = [...runtime.pluginToolNames];

      for (const name of ["optional_plugin_tool", "granola__list_meetings"]) {
        expect(await invoke(name, { senderIsOwner })).toMatchObject({
          ok: false,
          status: 404,
          error: { type: "not_found" },
        });
      }
      expect(runtime.coreExecute).not.toHaveBeenCalled();
      expect(runtime.mcpExecute).not.toHaveBeenCalled();
    });
  });

  it("requires optional plugin opt-in even without a profile", async () => {
    await withToolsInvokeTestState({ label: "mcp-invoke-optional" }, async () => {
      runtime.pluginToolNames = ["optional_plugin_tool"];
      runtime.optionalToolNames = [...runtime.pluginToolNames];
      expect(await invoke("optional_plugin_tool")).toMatchObject({ ok: false, status: 404 });
      expect(runtime.coreExecute).not.toHaveBeenCalled();
    });
  });

  it.each([
    { profile: "minimal", alsoAllow: ["optional_plugin_tool", "granola__list_meetings"] },
    { profile: "full" },
  ] satisfies NonNullable<OpenClawConfig["tools"]>[])(
    "preserves explicit plugin and MCP grants: %j",
    async (tools) => {
      await withToolsInvokeTestState({ label: "mcp-invoke-grant" }, async () => {
        runtime.cfg = { ...runtime.cfg, tools };
        runtime.pluginToolNames = ["optional_plugin_tool"];
        runtime.optionalToolNames = [...runtime.pluginToolNames];
        expect(await invoke("optional_plugin_tool")).toMatchObject({ ok: true });
        expect(await invoke("granola__list_meetings")).toMatchObject({ ok: true, source: "mcp" });
        expect(runtime.coreExecute).toHaveBeenCalledOnce();
        expect(runtime.mcpExecute).toHaveBeenCalledOnce();
      });
    },
  );

  it.each(["coding", "messaging"] as const)(
    "preserves configured MCP under %s",
    async (profile) => {
      await withToolsInvokeTestState({ label: "mcp-invoke-profile-grant" }, async () => {
        runtime.cfg = { ...runtime.cfg, tools: { profile } };
        expect(await invoke("granola__list_meetings")).toMatchObject({ ok: true, source: "mcp" });
        expect(runtime.mcpExecute).toHaveBeenCalledOnce();
      });
    },
  );

  it.each([
    ["coding", "github_read"],
    ["coding", "intent"],
    ["messaging", "intent"],
  ] as const)("preserves the %s manifest grant for %s", async (profile, name) => {
    await withToolsInvokeTestState({ label: "mcp-invoke-manifest-grant" }, async () => {
      runtime.cfg = { ...runtime.cfg, tools: { profile } };
      runtime.pluginToolNames = [name, "unrelated_plugin_tool"];
      expect(await invoke(name)).toMatchObject({ ok: true });
      expect(await invoke("unrelated_plugin_tool")).toMatchObject({ ok: false, status: 404 });
      expect(runtime.coreExecute).toHaveBeenCalledOnce();
    });
  });

  it.each([
    ["http", "selected", "messaging", "coding", false],
    ["rpc", "selected", "messaging", "coding", false],
    ["rpc", "other", "messaging", "coding", true],
    ["http", "other", "coding", "messaging", false],
    ["http", "selected", "coding", "messaging", true],
  ] as const)(
    "applies the session model profile to %s invocation for %s (%s / %s)",
    async (toolCallIdPrefix, model, selected, provider, coding) => {
      await withToolsInvokeTestState({ label: "invoke-model-profile" }, async () => {
        runtime.cfg = {
          ...runtime.cfg,
          tools: {
            profile: "coding",
            byProvider: {
              fixture: { profile: provider },
              "fixture/selected": { profile: selected },
            },
          },
        };
        runtime.pluginToolNames = ["intent", "github_read"];
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          {
            sessionId: "invoke-profile",
            updatedAt: Date.now(),
            providerOverride: "fixture",
            modelOverride: model,
            modelOverrideSource: "user",
            modelOverrideRouteResolution: "resolved",
          },
        );
        const call = (name: string) =>
          invokeGatewayTool({
            cfg: runtime.cfg,
            input: { name, sessionKey },
            senderIsOwner: true,
            toolCallIdPrefix,
          });
        expect(await call("intent")).toMatchObject({ ok: true });
        expect(await call("github_read")).toMatchObject(
          coding ? { ok: true } : { ok: false, status: 404, error: { type: "not_found" } },
        );
        expect(runtime.coreExecute).toHaveBeenCalledTimes(coding ? 2 : 1);
      });
    },
  );

  it("intersects manifest grants with the provider profile", async () => {
    await withToolsInvokeTestState({ label: "mcp-invoke-provider-profile" }, async () => {
      runtime.cfg = {
        ...runtime.cfg,
        tools: { profile: "coding", byProvider: { openai: { profile: "messaging" } } },
      };
      runtime.pluginToolNames = ["github_read", "intent", "unrelated_plugin_tool"];
      const { tools } = await resolveGatewayScopedTools({
        cfg: runtime.cfg,
        sessionKey: "agent:main:main",
        modelProvider: "openai",
        senderIsOwner: true,
      });
      expect(tools.map(({ name }) => name)).toContain("intent");
      expect(tools.map(({ name }) => name)).not.toContain("github_read");
      expect(tools.map(({ name }) => name)).not.toContain("unrelated_plugin_tool");
    });
  });

  it("runs a configured MCP tool on a private single-server runtime", async () => {
    await withToolsInvokeTestState({ label: "mcp-invoke" }, async () => {
      const outcome = await invoke("granola__list_meetings");

      expect(outcome).toMatchObject({
        ok: true,
        toolName: "granola__list_meetings",
        source: "mcp",
        result: { content: [{ type: "text", text: "meetings" }] },
      });
      expect(runtime.mcpExecute).toHaveBeenCalledWith(
        expect.any(String),
        { limit: 3 },
        expect.any(AbortSignal),
      );
      const [acquisition] = runtime.acquire.mock.calls[0] as [Record<string, unknown>];
      expect(acquisition.sessionId).toMatch(/^tools-invoke:/);
      expect(acquisition).not.toHaveProperty("sessionKey");
      expect(acquisition.toolDenylist).toEqual(["other__*"]);
      expect(runtime.retire).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: acquisition.sessionId }),
      );
      expect(runtime.disposeMaterialized).toHaveBeenCalledOnce();
    });
  });

  it("identifies the failing MCP server and tool only in the Gateway warning", async () => {
    await withToolsInvokeTestState({ label: "mcp-invoke-failure" }, async () => {
      using warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
      runtime.mcpExecute.mockRejectedValueOnce(new Error("missing required resultType"));

      expect(await invoke("granola__list_meetings")).toMatchObject({
        ok: false,
        status: 500,
        error: { type: "tool_error", message: "tool execution failed" },
      });
      expect(warn).toHaveBeenCalledWith(
        'tools-invoke: tool execution failed (MCP server "granola", tool "list_meetings"): Error: missing required resultType',
      );
    });
  });

  it("applies configured tool policy to MCP tools", async () => {
    await withToolsInvokeTestState({ label: "mcp-invoke-deny" }, async () => {
      runtime.cfg = { ...runtime.cfg, tools: { deny: ["granola__list_meetings"] } };

      const outcome = await invoke("granola__list_meetings");

      expect(outcome).toMatchObject({ ok: false, status: 404, error: { type: "not_found" } });
      expect(runtime.mcpExecute).not.toHaveBeenCalled();
      expect(runtime.disposeMaterialized).toHaveBeenCalledOnce();
    });
  });

  it("reports an unavailable server instead of a missing tool", async () => {
    await withToolsInvokeTestState({ label: "mcp-invoke-unavailable" }, async () => {
      runtime.diagnostics = [{ serverName: "granola", message: "connect failed" }];

      const outcome = await invoke("granola__list_meetings");

      expect(outcome).toMatchObject({
        ok: false,
        status: 500,
        error: {
          type: "tool_error",
          message: 'MCP server "granola" is unavailable: connect failed',
        },
      });
      expect(runtime.disposeMaterialized).toHaveBeenCalledOnce();
    });
  });

  it("retires the private runtime when acquisition fails", async () => {
    await withToolsInvokeTestState({ label: "mcp-invoke-acquire-failure" }, async () => {
      runtime.materialize.mockRejectedValueOnce(new Error("catalog failed"));

      const outcome = await invoke("granola__list_meetings");

      expect(outcome).toMatchObject({
        ok: false,
        status: 500,
        error: { type: "tool_error", message: "MCP server unavailable" },
      });
      expect(runtime.retire).toHaveBeenCalledOnce();
    });
  });

  it("invokes the suffixed name discovery advertises for a plugin-tool collision", async () => {
    await withToolsInvokeTestState({ label: "mcp-invoke-collision" }, async () => {
      runtime.pluginToolNames = ["granola__list_meetings"];
      runtime.materialize.mockImplementationOnce(
        async ({ reservedToolNames }: { reservedToolNames: readonly string[] }) => ({
          tools: [
            createMcpTool(
              "list_meetings",
              reservedToolNames.includes("granola__list_meetings")
                ? "granola__list_meetings-2"
                : "granola__list_meetings",
            ),
          ],
          dispose: runtime.disposeMaterialized,
        }),
      );

      const outcome = await invoke("granola__list_meetings-2");

      expect(outcome).toMatchObject({ ok: true, source: "mcp" });
      expect(runtime.mcpExecute).toHaveBeenCalledOnce();
      expect(runtime.coreExecute).not.toHaveBeenCalled();
    });
  });

  it.each(["session_status", "nope__list_meetings", "plain_plugin_tool"])(
    "does not connect MCP servers for %s",
    async (name) => {
      await withToolsInvokeTestState({ label: "mcp-invoke-unowned" }, async () => {
        await invoke(name);

        expect(runtime.acquire).not.toHaveBeenCalled();
      });
    },
  );
});

describe("tools.invoke configured MCP session policy", () => {
  it("does not connect a server the session disabled", async () => {
    await withToolsInvokeTestState({ label: "mcp-invoke-session-disabled" }, async () => {
      await storeOverrides({ mcpServers: { granola: false } });

      const outcome = await invoke("granola__list_meetings", { sessionKey });

      expect(outcome).toMatchObject({ ok: false, status: 404, error: { type: "not_found" } });
      expect(runtime.acquire).not.toHaveBeenCalled();
    });
  });

  it("refuses with 403 when caller authority is revoked during discovery", async () => {
    await withToolsInvokeTestState({ label: "mcp-invoke-revoked-discovery" }, async () => {
      let revoked = false;
      runtime.materialize.mockImplementationOnce(async () => {
        revoked = true;
        return { tools: [createMcpTool("list_meetings")], dispose: runtime.disposeMaterialized };
      });

      const outcome = await invokeGatewayTool({
        cfg: runtime.cfg,
        input: { name: "granola__list_meetings" },
        senderIsOwner: true,
        toolCallIdPrefix: "http",
        assertInvocationCurrent: () => {
          if (revoked) {
            throw Object.assign(new Error("Gateway requester authority changed"), {
              name: "ToolAuthorizationError",
              status: 403,
            });
          }
        },
      });

      expect(outcome).toMatchObject({
        ok: false,
        status: 403,
        error: { type: "tool_call_blocked" },
      });
      expect(runtime.mcpExecute).not.toHaveBeenCalled();
      expect(runtime.disposeMaterialized).toHaveBeenCalledOnce();
    });
  });

  it("refuses server I/O after the session's MCP policy changes mid-call", async () => {
    await withToolsInvokeTestState({ label: "mcp-invoke-session-change" }, async () => {
      await storeOverrides(undefined);
      const serverRequest = vi.fn(async () => ({ content: [] }));
      runtime.mcpExecute.mockImplementationOnce(async () => {
        await storeOverrides({ mcpServers: { granola: false } });
        return await withSessionMcpCallerAuthority(serverRequest)();
      });

      const outcome = await invoke("granola__list_meetings", { sessionKey });

      expect(outcome).toMatchObject({ ok: false, status: 403 });
      expect(serverRequest).not.toHaveBeenCalled();
    });
  });

  it("retires the runtime when the request is canceled during discovery", async () => {
    await withToolsInvokeTestState({ label: "mcp-invoke-cancel" }, async () => {
      const controller = new AbortController();
      let failDiscovery: (error: Error) => void = () => undefined;
      runtime.materialize.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failDiscovery = reject;
            controller.abort(new Error("client disconnected"));
          }),
      );
      runtime.retire.mockImplementationOnce(async () => {
        failDiscovery(new Error("connection closed"));
        return true;
      });

      await expect(invoke("granola__list_meetings", { signal: controller.signal })).rejects.toThrow(
        "client disconnected",
      );
      expect(runtime.retire).toHaveBeenCalledOnce();
      expect(runtime.mcpExecute).not.toHaveBeenCalled();
    });
  });
});
