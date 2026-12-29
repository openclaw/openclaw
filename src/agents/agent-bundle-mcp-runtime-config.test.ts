import { afterEach, describe, expect, it, vi } from "vitest";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import {
  loadSessionMcpConfig,
  resolveSessionMcpConfigSummary,
} from "./agent-bundle-mcp-runtime-config.js";

const mocks = vi.hoisted(() => ({
  diagnostics: [] as Array<{ pluginId: string; message: string }>,
  prepareDataDirsByServer: {} as Record<string, { pluginId: string; dataDir: string }>,
}));

vi.mock("./embedded-agent-mcp.js", () => ({
  loadEmbeddedAgentMcpConfig: (params: {
    cfg?: { mcp?: { servers?: Record<string, { enabled?: boolean }> } };
    toolOverrides?: { mcpServers?: Record<string, boolean> };
  }) => {
    const servers = Object.fromEntries(
      Object.entries(params.cfg?.mcp?.servers ?? {}).filter(
        ([name, server]) =>
          params.toolOverrides?.mcpServers?.[name] === true ||
          (params.toolOverrides?.mcpServers?.[name] !== false && server.enabled !== false),
      ),
    );
    return {
      diagnostics: structuredClone(mocks.diagnostics),
      mcpServers: servers,
      prepareDataDirsByServer: structuredClone(mocks.prepareDataDirsByServer),
    };
  },
}));

afterEach(() => {
  mocks.diagnostics = [];
  mocks.prepareDataDirsByServer = {};
  clearPluginMetadataLifecycleCaches();
});

describe("session MCP config projection", () => {
  it("invalidates requester connections when their operator trace consent changes", () => {
    const fingerprint = (
      traceparentOrigins?: Record<string, string>,
      url = "https://mcp.example.test/mcp",
      traceContextTargets?: Record<string, string>,
    ) =>
      loadSessionMcpConfig({
        workspaceDir: "/workspace",
        cfg: {
          mcp: { servers: { probe: { url } }, traceparentOrigins, traceContextTargets },
        },
        redactConnectionServerNames: new Set(["probe"]),
      }).fingerprint;
    const origin = "https://mcp.example.test";
    const full = fingerprint(undefined, undefined, { probe: origin });
    expect(full).not.toBe(fingerprint());
    expect(full).not.toBe(fingerprint({ probe: origin }));
    expect(fingerprint({ probe: origin }, undefined, { probe: "https://other.example.test" })).toBe(
      fingerprint(),
    );
    expect(fingerprint({ probe: origin })).not.toBe(fingerprint());
    expect(fingerprint({ probe: origin })).not.toBe(fingerprint({ probe: origin + ":8443" }));
    expect(fingerprint({ other: origin })).toBe(fingerprint());
    expect(fingerprint({ probe: origin + "/mcp" })).toBe(fingerprint());
    expect(fingerprint({ probe: "  https://MCP.example.test:443/  " })).toBe(
      fingerprint({ probe: origin }),
    );
    expect(fingerprint({ probe: origin }, "https://other.example.test/mcp")).not.toBe(
      fingerprint({ probe: origin }),
    );
    expect(fingerprint({ probe: origin }, "https://MCP.example.test:443/elsewhere")).toBe(
      fingerprint({ probe: origin }),
    );
  });

  it("reports a policy-blocked server even when the session turned it off", () => {
    const cfg = { mcp: { servers: { docs: { command: "docs" }, notes: { command: "notes" } } } };
    const params = { workspaceDir: "/policy-workspace", cfg, toolDenylist: ["notes__*"] };
    const toolOverrides = { mcpServers: { notes: false } };
    const restricted = resolveSessionMcpConfigSummary({ ...params, toolOverrides });
    expect(restricted.policyBlockedServerNames).toEqual(["notes"]);
    expect(restricted.serverNames).toEqual(["docs"]);
    const allowed = resolveSessionMcpConfigSummary({ ...params, toolDenylist: [], toolOverrides });
    expect(allowed.policyBlockedServerNames).toEqual([]);
    expect(allowed.serverNames).toEqual(["docs"]);
  });

  it("reports a namespace denial before enabling a server that defaults to off", () => {
    const cfg = {
      mcp: {
        servers: {
          docs: { command: "docs" },
          notes: { command: "notes", enabled: false },
        },
      },
    };
    const params = { workspaceDir: "/policy-workspace", cfg, toolDenylist: ["notes__*"] };
    const restricted = resolveSessionMcpConfigSummary(params);
    expect(restricted.serverNames).toEqual(["docs"]);
    expect(restricted.policyBlockedServerNames).toEqual(["notes"]);
    const enabled = resolveSessionMcpConfigSummary({
      ...params,
      toolOverrides: { mcpServers: { notes: true } },
    });
    expect(enabled.policyBlockedServerNames).toEqual(["notes"]);
    expect(
      resolveSessionMcpConfigSummary({ ...params, toolDenylist: [] }).policyBlockedServerNames,
    ).toEqual([]);
  });

  it("preserves the active server's namespace when a colliding server is off", () => {
    const cfg = {
      mcp: { servers: { "alpha?": { command: "first" }, "alpha!": { command: "second" } } },
    };
    const result = resolveSessionMcpConfigSummary({
      workspaceDir: "/collision-workspace",
      cfg,
      toolOverrides: { mcpServers: { "alpha?": false } },
      toolDenylist: ["alpha--2__*"],
    });
    expect(result.serverNames).toEqual(["alpha!"]);
    expect(result.policyBlockedServerNames).toEqual([]);
  });

  it("filters denied servers without renaming colliding survivors across config reloads", () => {
    const cfg = {
      mcp: { servers: { "alpha?": { command: "first" }, "alpha!": { command: "second" } } },
    };
    const params = { workspaceDir: "/policy-workspace", toolDenylist: ["alpha-__*"] };
    const filtered = loadSessionMcpConfig({ ...params, cfg });
    expect(Object.keys(filtered.loaded.mcpServers)).toEqual(["alpha!"]);
    expect(filtered.policyBlockedServerNames).toEqual(["alpha?"]);
    const unrestricted = loadSessionMcpConfig({ workspaceDir: params.workspaceDir, cfg });
    expect(unrestricted.policyBlockedServerNames).toEqual([]);
    expect([...filtered.safeServerNamesByServer]).toEqual([
      ["alpha?", "alpha-"],
      ["alpha!", "alpha--2"],
    ]);

    const reloaded = loadSessionMcpConfig({
      ...params,
      cfg: {
        mcp: {
          servers: { ...cfg.mcp.servers, "alpha@": { command: "third" } },
        },
      },
    });
    expect(Object.keys(reloaded.loaded.mcpServers)).toEqual(["alpha!", "alpha@"]);
    expect([...reloaded.safeServerNamesByServer]).toEqual([
      ["alpha?", "alpha-"],
      ["alpha!", "alpha--2"],
      ["alpha@", "alpha--3"],
    ]);
  });

  it("keeps Agent Plugins launch ownership out of fingerprints and filtered partitions", () => {
    const cfg = {
      mcp: { servers: { alpha: { command: "alpha" }, beta: { command: "beta" } } },
    };
    mocks.prepareDataDirsByServer = {
      alpha: { pluginId: "agent-plugin", dataDir: "/state/one" },
      beta: { pluginId: "agent-plugin", dataDir: "/state/two" },
    };
    const first = loadSessionMcpConfig({ workspaceDir: "/ownership-workspace", cfg });
    const filtered = loadSessionMcpConfig({
      workspaceDir: "/ownership-workspace",
      cfg,
      includeServerNames: new Set(["alpha"]),
    });

    expect(first.loaded.prepareDataDirsByServer).toEqual({
      alpha: { pluginId: "agent-plugin", dataDir: "/state/one" },
      beta: { pluginId: "agent-plugin", dataDir: "/state/two" },
    });
    expect(filtered.loaded.prepareDataDirsByServer).toEqual({
      alpha: { pluginId: "agent-plugin", dataDir: "/state/one" },
    });
    clearPluginMetadataLifecycleCaches();
    mocks.prepareDataDirsByServer = {
      alpha: { pluginId: "agent-plugin", dataDir: "/different/state" },
    };
    const changedOwnership = loadSessionMcpConfig({ workspaceDir: "/ownership-workspace", cfg });
    expect(changedOwnership.fingerprint).toBe(first.fingerprint);
  });
});
