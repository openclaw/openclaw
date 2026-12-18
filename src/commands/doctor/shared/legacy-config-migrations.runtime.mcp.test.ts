import { describe, expect, it } from "vitest";
import { findLegacyConfigIssues } from "../../../config/legacy.js";
import { migrateLegacyConfigForTest } from "./legacy-config-migrate.apply.test-support.js";

const command = (settings: Record<string, unknown>) => ({ command: "example-mcp", ...settings });
const transports = {
  http: { type: "http", url: "https://example.com/mcp" },
  sse: { type: "sse", url: "https://example.com/sse" },
  canonical: { type: "http", transport: "sse", url: "https://example.com/canonical" },
  local: { type: "stdio", command: "node", args: ["server.js"] },
};
const canonicalTransports = {
  http: { transport: "streamable-http", url: "https://example.com/mcp" },
  sse: { transport: "sse", url: "https://example.com/sse" },
  canonical: { transport: "sse", url: "https://example.com/canonical" },
  local: { command: "node", args: ["server.js"] },
};

describe("legacy MCP server config migrate", () => {
  it.each(["mcp", "nodeHost"])("keeps explicit %s server options over legacy aliases", (scope) => {
    const legacy = {
      disabled: true,
      workingDirectory: "/legacy",
      supports_parallel_tool_calls: true,
      ssl_verify: false,
      client_cert: "legacy.crt",
      client_key: "legacy.key",
    };
    const current = {
      enabled: true,
      cwd: "/current",
      supportsParallelToolCalls: false,
      sslVerify: true,
      clientCert: "current.crt",
      clientKey: "current.key",
    };
    const codex = { default_tools_approval_mode: "prompt", agents: ["main"] };
    const mcp = {
      servers: {
        old: command({ ...legacy, codex }),
        both: command({
          ...legacy,
          ...current,
          codex: { ...codex, defaultToolsApprovalMode: "auto" },
        }),
      },
    };
    const raw = scope === "mcp" ? { mcp } : { nodeHost: { mcp } };
    const result = migrateLegacyConfigForTest(raw);
    const servers =
      scope === "mcp" ? result.config?.mcp?.servers : result.config?.nodeHost?.mcp?.servers;
    expect(servers).toEqual({
      old: command({
        enabled: false,
        cwd: "/legacy",
        supportsParallelToolCalls: true,
        sslVerify: false,
        clientCert: "legacy.crt",
        clientKey: "legacy.key",
        codex: { defaultToolsApprovalMode: "prompt", agents: ["main"] },
      }),
      both: command({ ...current, codex: { defaultToolsApprovalMode: "auto", agents: ["main"] } }),
    });
    const explanation = result.changes.join("\n");
    expect(explanation).toMatch(/cwd.*workingDirectory/);
    expect(explanation).toContain("existing replacement setting was kept");
    expect(explanation).not.toContain("/legacy");
    expect(explanation).not.toContain("legacy.key");
    expect(migrateLegacyConfigForTest(result.config)).toEqual({ config: null, changes: [] });
  });

  it.each([
    {
      name: "disabled flags",
      raw: {
        mcp: {
          servers: {
            disabled: command({ disabled: true }),
            enabled: command({ disabled: false }),
            canonical: command({ disabled: true, enabled: true }),
          },
        },
      },
      expected: {
        mcp: {
          servers: {
            disabled: command({ enabled: false }),
            enabled: command({ enabled: true }),
            canonical: command({ enabled: true }),
          },
        },
      },
      paths: ["mcp.servers"],
      message: 'unsupported "disabled" key',
    },
    {
      name: "working directories",
      raw: {
        mcp: {
          servers: {
            legacy: command({ workingDirectory: "/legacy" }),
            canonical: command({ cwd: "/canonical", workingDirectory: "/legacy" }),
          },
        },
        nodeHost: { mcp: { servers: { legacy: command({ workingDirectory: "/node-legacy" }) } } },
      },
      expected: {
        mcp: {
          servers: {
            legacy: command({ cwd: "/legacy" }),
            canonical: command({ cwd: "/canonical" }),
          },
        },
        nodeHost: { mcp: { servers: { legacy: command({ cwd: "/node-legacy" }) } } },
      },
      paths: ["mcp.servers", "nodeHost.mcp.servers"],
      message: "use camelCase spellings and cwd",
    },
    {
      name: "standalone node-host working directories",
      raw: { nodeHost: { mcp: { servers: { local: { workingDirectory: "/node" } } } } },
      expected: { nodeHost: { mcp: { servers: { local: { cwd: "/node" } } } } },
      paths: ["nodeHost.mcp.servers"],
      message: "use camelCase spellings and cwd",
    },
    {
      name: "server timeouts in both scopes",
      raw: {
        mcp: {
          servers: {
            alias: command({ connectTimeout: 2, connect_timeout: 3, timeout: 4 }),
            canonical: command({ connectTimeout: 2, connectionTimeoutMs: 500 }),
          },
        },
        nodeHost: {
          mcp: {
            servers: {
              alias: command({ connect_timeout: 1.5, timeout: 4, requestTimeoutMs: 750 }),
            },
          },
        },
      },
      expected: {
        mcp: {
          servers: {
            alias: command({ connectionTimeoutMs: 2000, requestTimeoutMs: 4000 }),
            canonical: command({ connectionTimeoutMs: 500 }),
          },
        },
        nodeHost: {
          mcp: {
            servers: {
              alias: command({ connectionTimeoutMs: 1500, requestTimeoutMs: 750 }),
            },
          },
        },
      },
      paths: ["mcp.servers", "nodeHost.mcp.servers"],
      message: "timeout aliases were retired",
    },
    ...(["mcp", "nodeHost"] as const).map((owner) => ({
      name: `${owner} transports`,
      raw:
        owner === "mcp"
          ? { mcp: { servers: transports } }
          : { nodeHost: { mcp: { servers: transports } } },
      expected:
        owner === "mcp"
          ? { mcp: { servers: canonicalTransports } }
          : { nodeHost: { mcp: { servers: canonicalTransports } } },
      paths: [owner === "mcp" ? "mcp.servers" : "nodeHost.mcp.servers"],
      message: "CLI-native type aliases",
    })),
  ])("canonicalizes $name with explicit values winning", ({ raw, expected, paths, message }) => {
    expect(findLegacyConfigIssues(raw)).toEqual(
      paths.map((path) => ({ path, message: expect.stringContaining(message) })),
    );
    const res = migrateLegacyConfigForTest(raw);
    expect(res.config).toEqual(expected);
    expect(migrateLegacyConfigForTest(res.config)).toEqual({ config: null, changes: [] });
  });
});
