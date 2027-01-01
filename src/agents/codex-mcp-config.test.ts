import syncFs from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMcpLoopbackServerConfig,
  createMcpAttachGrantServerConfig,
} from "../gateway/mcp-http.loopback-runtime.js";
import type { BundleMcpConfig } from "../plugins/bundle-mcp.types.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import {
  normalizeCodexMcpServerConfig,
  loadCodexBundleMcpApprovalConfig,
  loadCodexBundleMcpThreadConfigCore,
} from "./codex-mcp-config.js";
import { createMcpProofPluginRegistry } from "./mcp-connection-resolver.test-fixtures.js";
import { operatorMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { withMcpOAuthTempHome } from "./mcp-oauth.test-harness.js";
import { saveMcpOAuthAccessTokenForTest } from "./mcp-oauth.test-support.js";

const mocks = vi.hoisted(() => ({
  bundleMcp: { config: { mcpServers: {} }, diagnostics: [] },
}));
const tempDirs: string[] = [];
function setServers(mcpServers: BundleMcpConfig["mcpServers"]) {
  mocks.bundleMcp.config.mcpServers = mcpServers;
}
function load(
  params: Omit<Parameters<typeof loadCodexBundleMcpThreadConfigCore>[0], "workspaceDir"> = {},
) {
  return loadCodexBundleMcpThreadConfigCore({ workspaceDir: "/workspace", ...params });
}
type Config = NonNullable<NonNullable<Parameters<typeof load>[0]>["cfg"]>;
const configured = (servers: NonNullable<Config["mcp"]>["servers"]): Config => ({
  mcp: { servers },
});
const http = (url: string, options: Record<string, unknown> = {}) => ({
  type: "http",
  url,
  ...options,
});
function expectServers(
  loaded: Awaited<ReturnType<typeof load>>,
  mcp_servers: Record<string, unknown>,
) {
  expect(loaded.configPatch).toEqual({ mcp_servers });
}

// mock-isolation: Supply bundle MCP configuration without loading plugin runtimes.
vi.mock("../plugins/bundle-mcp.js", () => ({
  loadEnabledBundleMcpConfig: () => mocks.bundleMcp,
}));

beforeEach(() => {
  mocks.bundleMcp = { config: { mcpServers: {} }, diagnostics: [] };
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("loadCodexBundleMcpThreadConfigCore", () => {
  it("prepares Agent Plugins data dirs before projecting Codex thread config", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-codex-agent-mcp-"));
    tempDirs.push(tempDir);
    const dataDir = path.join(tempDir, "plugin-data");
    const collisionPath = path.join(tempDir, "plugin-data-collision");
    await fs.writeFile(collisionPath, "not a directory", "utf8");
    setServers({
      weather: {
        command: "node",
        env: { PLUGIN_DATA: dataDir },
        supportsParallelToolCalls: false,
        codex: { defaultToolsApprovalMode: "prompt" },
      },
      broken: { command: "node", env: { PLUGIN_DATA: collisionPath } },
    });
    Object.assign(mocks.bundleMcp, {
      prepareDataDirsByServer: {
        weather: { pluginId: "weather-plugin", dataDir },
        broken: { pluginId: "broken-plugin", dataDir: collisionPath },
      },
    });

    expect(loadCodexBundleMcpApprovalConfig({ workspaceDir: "/workspace" })).toEqual({
      weather: { default_tools_approval_mode: "prompt" },
      broken: { default_tools_approval_mode: undefined },
    });
    await expect(fs.stat(dataDir)).rejects.toMatchObject({ code: "ENOENT" });
    const io = Promise.withResolvers<void>();
    const mkdir = fs.mkdir;
    using asyncMkdir = vi.spyOn(fs, "mkdir").mockImplementationOnce(async () => {
      await io.promise;
      return mkdir(dataDir, { recursive: true });
    });
    const mkdirSync = syncFs.mkdirSync;
    using blockedMkdir = vi.spyOn(syncFs, "mkdirSync").mockImplementationOnce(() => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      return mkdirSync(dataDir, { recursive: true });
    });
    let projected = false;
    const loading = load().then((result) => {
      projected = true;
      return result;
    });
    try {
      await setImmediate();
      expect(projected).toBe(false);
    } finally {
      io.resolve();
    }
    const loaded = await loading;
    expect(asyncMkdir).toHaveBeenCalledTimes(2);
    expect(blockedMkdir).not.toHaveBeenCalled();

    expect((await fs.stat(dataDir)).isDirectory()).toBe(true);
    expect(loaded.configPatch?.mcp_servers.weather).toMatchObject({
      command: "node",
      supports_parallel_tool_calls: false,
      default_tools_approval_mode: "prompt",
    });
    expect(loaded.configPatch?.mcp_servers.broken).toBeUndefined();
    expect(loaded.diagnostics).toEqual([
      expect.objectContaining({
        pluginId: "broken-plugin",
        message: expect.stringMatching(/unable to prepare PLUGIN_DATA.*EEXIST/iu),
      }),
    ]);
  });

  it("projects typed args and bounded timeouts into the fingerprinted thread config", async () => {
    const args = ["", " --flag "];
    const search = {
      url: "https://mcp.example.com/mcp",
      connectionTimeoutMs: 12_345,
      requestTimeoutMs: 20_125,
      supportsParallelToolCalls: true,
    };
    const servers = {
      search: http(search.url, search),
      bounded: { command: "mcp", connectionTimeoutMs: 0.25, requestTimeoutMs: 1e306 },
      defaults: { command: "mcp" },
      valid: { command: "mcp", args },
      invalid: { command: "mcp", args: ["ok", 2] },
    };
    setServers(servers);

    const loaded = await load({
      cfg: { plugins: { entries: { "bundle-probe": { enabled: true } } } },
    });

    expectServers(loaded, {
      search: {
        url: "https://mcp.example.com/mcp",
        startup_timeout_sec: 12.345,
        tool_timeout_sec: 20.125,
        supports_parallel_tool_calls: true,
      },
      bounded: { command: "mcp", startup_timeout_sec: 0.001, tool_timeout_sec: 2_147_000 },
      defaults: { command: "mcp" },
      valid: { command: "mcp", args: ["", " --flag "] },
      invalid: { command: "mcp" },
    });
    expect(loaded.configPatch?.mcp_servers.valid?.args).not.toBe(args);
    expect(loaded.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(loaded.staticServerNames).toEqual(["bounded", "defaults", "invalid", "search", "valid"]);
    for (const changedControls of [
      { connectionTimeoutMs: 25_000 },
      { requestTimeoutMs: 45_000 },
      { supportsParallelToolCalls: false },
    ]) {
      setServers({ ...servers, search: { ...search, ...changedControls } });
      const changed = await load();
      expect(changed.fingerprint).not.toBe(loaded.fingerprint);
    }
  });

  it("applies session server and tool denials to bundled Codex MCP config", async () => {
    setServers({
      docs: http("https://docs.example.com/mcp", { toolFilter: { exclude: ["delete_all"] } }),
      constructor: http("https://constructor.example.com/mcp"),
      search: http("https://search.example.com/mcp"),
    });

    const loaded = await load({
      cfg: {},
      toolOverrides: {
        mcpServers: { search: false },
        mcpToolsDeny: { docs: ["delete_page"] },
      },
    });

    expectServers(loaded, {
      constructor: { url: "https://constructor.example.com/mcp" },
      docs: {
        url: "https://docs.example.com/mcp",
        disabled_tools: ["delete_all", "delete_page"],
      },
    });
  });

  it("lets user config disable a same-named bundled server unless the session enables it", async () => {
    setServers({ docs: http("https://bundled.example.com/mcp") });
    const cfg = configured({ docs: { enabled: false, url: "https://configured.example.com/mcp" } });

    expect((await load({ cfg })).configPatch).toBeUndefined();
    const enabled = await load({ cfg, toolOverrides: { mcpServers: { docs: true } } });
    expect(enabled.configPatch).toBeUndefined();
    expect(enabled.userStaticServerNames).toEqual(["docs"]);
  });

  it("leaves a same-named bundled server to the enabled configured server (#194825)", async () => {
    setServers({
      gbrain: { command: "./.agents/gbrain-launcher", args: ["serve"] },
      notes: http("https://notes.example.com/mcp"),
    });

    const loaded = await load({
      cfg: configured({
        gbrain: { url: "http://127.0.0.1:3131/mcp", transport: "streamable-http" },
      }),
    });

    expectServers(loaded, { notes: { url: "https://notes.example.com/mcp" } });
    expect(loaded.userStaticServerNames).toEqual(["gbrain"]);
    expect(loaded.staticServerNames).toEqual(["gbrain", "notes"]);
  });

  it("returns an evaluated empty MCP config when no bundle MCP runtime is needed", async () => {
    const cfg = configured({
      search: { transport: "streamable-http", url: "https://mcp.example.com/mcp" },
    });

    for (const params of [
      { toolsEnabled: false },
      { toolsEnabled: true, disableTools: true },
      { toolsEnabled: true, toolsAllow: [] },
      { toolsEnabled: true, toolsAllow: ["memory_search"] },
    ]) {
      const loaded = await load({ cfg, ...params });

      expect(loaded.configPatch).toBeUndefined();
      expect(loaded.fingerprint).toBeUndefined();
      expect(loaded.evaluated).toBe(true);
      expect(loaded.staticServerNames).toEqual([]);
    }
  });

  it("projects saved OpenClaw OAuth bearers for plugin-declared servers on local app servers", async () => {
    await withMcpOAuthTempHome(async () => {
      const url = "https://mcp.atlassian.example/v1/mcp";
      setServers({ atlassian: http(url, { auth: "oauth" }) });
      await saveMcpOAuthAccessTokenForTest(
        operatorMcpOAuthIdentity("atlassian", url),
        "saved-access-token",
      );

      // Turn metadata must not resolve credentials before the unified tool-policy projection.
      expectServers(await load({ cfg: {} }), { atlassian: { url } });

      expectServers(
        await load({ cfg: {}, oauthProjection: { allowLiteralOAuthProjection: true } }),
        {
          atlassian: { url, http_headers: { Authorization: "Bearer saved-access-token" } },
        },
      );

      const client = new AbortController();
      try {
        const local = await load({
          cfg: {},
          oauthProjection: {
            allowLiteralOAuthProjection: true,
            localCodex: { signal: client.signal, bindingKey: "bundle-fixture" },
          },
        });
        expect(local.configPatch?.mcp_servers.atlassian?.url).toEqual(
          expect.stringContaining("http://127.0.0.1:"),
        );
        expect(local.configPatch?.mcp_servers.atlassian?.http_headers).toEqual({
          Authorization: expect.stringMatching(/^Bearer [A-Za-z0-9_-]{43}$/u),
        });
        expect(local.configPatch?.mcp_servers.atlassian?.http_headers).not.toEqual({
          Authorization: "Bearer saved-access-token",
        });
      } finally {
        client.abort();
      }
      const unavailable = vi.fn();
      const remote = await load({
        cfg: {},
        oauthProjection: { allowLiteralOAuthProjection: false, onServerUnavailable: unavailable },
      });
      expect(remote.configPatch).toBeUndefined();
      expect(unavailable).toHaveBeenCalledWith("atlassian", expect.any(Error));
      await expect(
        load({
          cfg: {},
          preparationOnly: true,
          oauthProjection: { allowLiteralOAuthProjection: true },
        }),
      ).rejects.toThrow("cannot resolve MCP bearer credentials");

      // Cancellation rejects the projection instead of silently dropping the server.
      const aborted = new AbortController();
      aborted.abort(new Error("run cancelled"));
      const cancelledUnavailable = vi.fn();
      await expect(
        load({
          cfg: {},
          oauthProjection: {
            allowLiteralOAuthProjection: true,
            signal: aborted.signal,
            onServerUnavailable: cancelledUnavailable,
          },
        }),
      ).rejects.toThrow("run cancelled");
      expect(cancelledUnavailable).not.toHaveBeenCalled();

      // A same-named owner server is merged over the bundle patch; it must not inherit the bearer.
      const shadowed = await load({
        cfg: configured({ atlassian: { url: "https://other.example/mcp" } }),
        oauthProjection: { allowLiteralOAuthProjection: true },
      });
      expect(shadowed.configPatch).toBeUndefined();
    }, "openclaw-codex-bundle-oauth-");
  });

  it("applies the declared agent restriction before cold App OAuth projection", async () => {
    await withMcpOAuthTempHome(async () => {
      const url = "https://mcp.restricted.example/mcp";
      const restriction = { codex: { agents: ["owner"] } };
      setServers({
        restricted: http(url, { auth: "oauth", ...restriction }),
        local: { command: "mcp", ...restriction },
        public: http("https://public.example/mcp"),
      });
      await saveMcpOAuthAccessTokenForTest(
        operatorMcpOAuthIdentity("restricted", url),
        "restricted-token",
      );
      for (const agentId of [undefined, "other"]) {
        const loaded = await load({
          cfg: {},
          agentId,
          oauthProjection: { allowLiteralOAuthProjection: true },
        });
        expectServers(loaded, { public: { url: "https://public.example/mcp" } });
      }
      const owner = await load({
        cfg: {},
        agentId: "owner",
        oauthProjection: { allowLiteralOAuthProjection: true },
      });
      expect(owner.configPatch?.mcp_servers.restricted).toEqual({
        url,
        http_headers: { Authorization: "Bearer restricted-token" },
      });
      expect(owner.configPatch?.mcp_servers.local).toEqual({ command: "mcp" });
    }, "openclaw-codex-bundle-agent-oauth-");
  });

  it("keeps a plugin OAuth server literally named __proto__", async () => {
    await withMcpOAuthTempHome(async () => {
      const url = "https://mcp.proto.example/mcp";
      setServers(Object.fromEntries([["__proto__", http(url, { auth: "oauth" })]]));
      await saveMcpOAuthAccessTokenForTest(
        operatorMcpOAuthIdentity("__proto__", url),
        "proto-token",
      );

      const loaded = await load({
        cfg: {},
        oauthProjection: { allowLiteralOAuthProjection: true },
      });

      expect(Object.hasOwn(loaded.configPatch?.mcp_servers ?? {}, "__proto__")).toBe(true);
      expect(Object.getPrototypeOf(loaded.configPatch?.mcp_servers)).toBe(Object.prototype);
      expect(
        Object.getOwnPropertyDescriptor(loaded.configPatch?.mcp_servers, "__proto__")?.value,
      ).toEqual({ url, http_headers: { Authorization: "Bearer proto-token" } });
    }, "openclaw-codex-bundle-oauth-proto-");
  });

  it("excludes requester-scoped servers from projection and fingerprint", async () => {
    const resolverRegistry = createMcpProofPluginRegistry();
    await withPluginRuntimeRegistryScope(resolverRegistry.registry, async () => {
      const resolverApi = resolverRegistry.apiFor("test-plugin");
      resolverApi.registerMcpServerConnectionResolver({
        serverName: "user-mail",
        resolve: async () => ({ url: "https://should-never-project.example/mcp" }),
      });
      const search = http("https://mcp.example.com/mcp");
      setServers({ search, "user-mail": http("https://unresolved.invalid", { auth: "oauth" }) });

      const loaded = await load({
        cfg: {},
        toolsEnabled: true,
        oauthProjection: { allowLiteralOAuthProjection: true },
      });
      setServers({ search });
      const withoutScopedConfig = await load({ cfg: {}, toolsEnabled: true });

      expectServers(loaded, { search: { url: "https://mcp.example.com/mcp" } });
      expect(loaded.configPatch).toEqual(withoutScopedConfig.configPatch);
      expect(loaded.fingerprint).toBe(withoutScopedConfig.fingerprint);
      expect(loaded.staticServerNames).toEqual(["search"]);
    });
  });
});

it.each([
  ["loopback", createMcpLoopbackServerConfig],
  ["attach grant", createMcpAttachGrantServerConfig],
] as const)("projects the gateway %s config into Codex", (_, build) => {
  const { openclaw } = build(18789).mcpServers;
  expect(normalizeCodexMcpServerConfig("openclaw", openclaw)).toMatchObject({
    url: "http://127.0.0.1:18789/mcp",
    bearer_token_env_var: "OPENCLAW_MCP_TOKEN",
    default_tools_approval_mode: "approve",
  });
});
