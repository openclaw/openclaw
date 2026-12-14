import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import type { McpServerConfig } from "../../config/types.mcp.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { buildSystemAgentToolsMcpServerConfig } from "../../mcp/openclaw-tools-serve-config.js";
import {
  writeBundleTextFiles,
  writeClaudeBundleManifest,
} from "../../plugins/bundle-mcp.test-support.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { peekSessionMcpRuntime } from "../agent-bundle-mcp-manager-api.js";
import { persistAuthProfileBatch } from "../auth-profiles/upsert-with-lock.js";
import { loadCodexBundleMcpThreadConfigCore } from "../codex-mcp-config.js";
import {
  loopbackConfig,
  policyConfig,
  prepareMcp as prepareCliBundleMcpConfig,
  trackMcpPreparation,
  userMcpConfig,
} from "./bundle-mcp-fixtures.test-support.js";
import {
  cliBundleMcpHarness,
  cliNativeMcpPolicyContext,
  prepareBundleProbeCliConfig,
  prepareNativeMcpTestConfig,
  setupCliBundleMcpTestHarness,
  writeCliMcpPolicyProbeServer,
} from "./bundle-mcp.test-support.js";

setupCliBundleMcpTestHarness();

describe("Codex app-server MCP projection of plugin bundle servers", () => {
  let homeDir = "";
  let bundle = { marker: "", script: "" };
  let shadowed = { marker: "", script: "" };
  let pluginRoot = "";
  const writeProbe = async (name: string) => {
    const marker = path.join(homeDir, `${name}.starts`);
    const script = path.join(homeDir, `${name}-probe.mjs`);
    const probeUrl = pathToFileURL(await writeCliMcpPolicyProbeServer()).href;
    await fs.writeFile(
      script,
      `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(marker)}, "start\\n");\nawait import(${JSON.stringify(probeUrl)});\n`,
    );
    return { marker, script };
  };
  const starts = (marker: string) => fs.readFile(marker, "utf8").catch(() => "");
  const project = (
    tools: OpenClawConfig["tools"],
    servers?: Record<string, McpServerConfig>,
    sessionId = `bundle-policy-${randomUUID()}`,
  ) =>
    withEnvAsync({ HOME: homeDir, OPENCLAW_STATE_DIR: path.join(homeDir, ".openclaw") }, () =>
      prepareNativeMcpTestConfig({
        sessionId,
        workspaceDir: cliBundleMcpHarness.bundleProbeWorkspaceDir,
        config: {
          plugins: {
            entries: { "bundle-policy": { enabled: true }, "bundle-other": { enabled: false } },
          },
          tools,
          ...(servers ? { mcp: { servers } } : {}),
        },
      }),
    );
  const runtimeProfile: { profile: "minimal"; alsoAllow: string[] } = {
    profile: "minimal",
    alsoAllow: ["group:fs", "group:runtime"],
  };

  beforeAll(async () => {
    homeDir = await cliBundleMcpHarness.tempHarness.createTempDir("openclaw-codex-bundle-policy-");
    bundle = await writeProbe("bundle");
    shadowed = await writeProbe("shadowed");
    const otherPlugin = await writeClaudeBundleManifest({
      homeDir,
      pluginId: "bundle-other",
      manifest: { name: "bundle-other" },
    });
    await writeBundleTextFiles(otherPlugin, {
      ".mcp.json": JSON.stringify({
        mcpServers: { shadowed: { command: process.execPath, args: [shadowed.script] } },
      }),
    });
    pluginRoot = await writeClaudeBundleManifest({
      homeDir,
      pluginId: "bundle-policy",
      manifest: { name: "bundle-policy" },
    });
    await writeBundleTextFiles(pluginRoot, {
      ".mcp.json": JSON.stringify({
        mcpServers: { tracker: { command: process.execPath, args: [bundle.script] } },
      }),
    });
  });

  it.each<[string, OpenClawConfig["tools"]]>([
    ["a profile without bundle-mcp", runtimeProfile],
    ["a bundle-mcp deny", { ...runtimeProfile, deny: ["bundle-mcp"] }],
  ])("does not start or project bundle servers for %s", async (_label, tools) => {
    await fs.rm(bundle.marker, { force: true });
    expect(await project(tools)).toBeUndefined();
    expect(await starts(bundle.marker)).toBe("");
  });

  it.each<[string, OpenClawConfig["tools"]]>([
    ["coding", { profile: "coding" }],
    [
      "alsoAllow bundle-mcp",
      { ...runtimeProfile, alsoAllow: [...runtimeProfile.alsoAllow, "bundle-mcp"] },
    ],
  ])("projects bundle servers the %s profile allows", async (_label, tools) => {
    const patch = await project(tools);
    expect(Object.keys(patch?.mcp_servers ?? {})).toEqual(["tracker"]);
    expect(patch?.mcp_servers.tracker).toMatchObject({
      args: [bundle.script],
      enabled_tools: ["delete_docs", "read_docs"],
    });
  });

  it("projects only the bundle tools an allowlist names", async () => {
    const patch = await project({
      ...runtimeProfile,
      alsoAllow: [...runtimeProfile.alsoAllow, "tracker__read_docs"],
    });
    expect(patch?.mcp_servers.tracker).toMatchObject({
      enabled_tools: ["read_docs"],
      disabled_tools: ["app_docs", "delete_docs", "task_docs"],
    });
  });

  it.each([
    ["app-server", "grant", "configured"],
    ["app-server", "deny", "configured"],
    ["cli", "grant", "configured"],
    ["cli", "deny", "configured"],
    ["cli", "grant", "bundle"],
    ["cli", "deny", "bundle"],
  ] as const)(
    "preserves an ordinary %s MCP %s when an unavailable %s connector collides",
    async (adapter, policy, owner) => {
      const requester = await writeProbe(`requester-collision-${adapter}-${policy}-${owner}`);
      const configured = await writeProbe(`static-collision-${adapter}-${policy}-${owner}`);
      const sessionId = `projection-collision-${adapter}-${policy}-${owner}-${randomUUID()}`;
      const unavailable: McpServerConfig = {
        enabled: true,
        command: process.execPath,
        args: [requester.script],
        auth: "oauth",
        oauth:
          adapter === "cli"
            ? { authProfileId: `missing-${sessionId}` }
            : { identity: "per-requester" },
      };
      const alias = owner === "bundle" ? "collision--2" : "collision-";
      let plugins: OpenClawConfig["plugins"] = { enabled: false };
      if (owner === "bundle") {
        const pluginId = `collision-${policy}`;
        const root = await writeClaudeBundleManifest({
          homeDir,
          pluginId,
          manifest: { name: pluginId },
        });
        await writeBundleTextFiles(root, {
          ".mcp.json": JSON.stringify({ mcpServers: { "collision?": unavailable } }),
        });
        plugins = { allow: [pluginId], entries: { [pluginId]: { enabled: true } } };
      }
      const config: OpenClawConfig = {
        plugins,
        tools: {
          profile: "coding",
          ...(policy === "deny" ? { deny: [`${alias}__*`] } : {}),
        },
        mcp: {
          servers: {
            ...(owner === "configured" ? { "collision?": unavailable } : {}),
            "collision!": { command: process.execPath, args: [configured.script] },
          },
        },
      };
      await withEnvAsync(
        { HOME: homeDir, OPENCLAW_STATE_DIR: path.join(homeDir, ".openclaw") },
        async () => {
          const workspaceDir = cliBundleMcpHarness.bundleProbeWorkspaceDir;
          const toolsAllow = policy === "grant" ? [`${alias}__read_docs`] : undefined;
          if (adapter === "app-server") {
            const patch = await prepareNativeMcpTestConfig({
              sessionId,
              workspaceDir,
              config,
              toolsAllow,
            });
            if (policy === "deny") {
              expect.soft(patch).toBeUndefined();
            } else {
              expect.soft(Object.keys(patch?.mcp_servers ?? {})).toEqual(["collision!"]);
              expect.soft(patch?.mcp_servers["collision!"]).toMatchObject({
                enabled_tools: ["read_docs"],
                disabled_tools: ["app_docs", "delete_docs", "task_docs"],
              });
            }
          } else {
            const prepared = await prepareCliBundleMcpConfig({
              workspaceDir,
              config,
              mode: "codex-config-overrides",
              nativeMcpPolicy: {
                ...cliNativeMcpPolicyContext(config, sessionId, workspaceDir),
                runtimeToolsAllow: toolsAllow,
              },
            });
            const projected = prepared.backend.args?.find((arg) => arg.startsWith("mcp_servers="));
            expect.soft(projected).not.toContain("collision?");
            if (policy === "deny") {
              expect.soft(projected).not.toContain("collision!");
            } else {
              expect.soft(projected).toContain("collision!");
              expect.soft(projected).toContain('enabled_tools = ["read_docs"]');
              expect
                .soft(projected)
                .toContain('disabled_tools = ["app_docs", "delete_docs", "task_docs"]');
            }
          }
        },
      );
      expect.soft(await starts(requester.marker)).toBe("");
      if (policy === "deny") {
        expect(await starts(configured.marker)).toBe("");
      } else {
        expect(await starts(configured.marker)).toContain("start\n");
      }
    },
  );

  it.each(["absent", "empty", "selected"] as const)(
    "projects only selected OAuth bearers with %s native policy",
    async (policy) => {
      const stateDir = await cliBundleMcpHarness.tempHarness.createTempDir("openclaw-cli-oauth-");
      const profileId = `cli-oauth-${randomUUID()}`;
      const token = `synthetic-access-${randomUUID()}`;
      await persistAuthProfileBatch({
        stateDir,
        profiles: [
          {
            profileId,
            credential: {
              type: "oauth",
              provider: "fixture",
              access: token,
              refresh: "synthetic-refresh",
              expires: Date.now() + 3_600_000,
            },
          },
        ],
      });
      await withEnvAsync({ HOME: stateDir, OPENCLAW_STATE_DIR: stateDir }, async () => {
        const config: OpenClawConfig = {
          plugins: { enabled: false },
          tools: { profile: "coding" },
          mcp: {
            servers: {
              unrelated: {
                url: "https://fixture.invalid/mcp",
                auth: "oauth",
                oauth: { authProfileId: profileId },
              },
            },
          },
        };
        const workspaceDir = cliBundleMcpHarness.bundleProbeWorkspaceDir;
        const prepared = await prepareCliBundleMcpConfig({
          config,
          workspaceDir,
          mode: "codex-config-overrides",
          env: { PRESERVED: "yes" },
          ...(policy === "selected"
            ? {}
            : { toolBindings: { scribeReaders: { pluginId: "none", skills: [] } } }),
          ...(policy === "empty"
            ? { nativeMcpPolicy: cliNativeMcpPolicyContext(config, randomUUID(), workspaceDir) }
            : {}),
        });
        const projected = prepared.backend.args?.find((arg) => arg.startsWith("mcp_servers="));
        if (policy === "selected") {
          expect(projected).toContain("unrelated");
          expect(Object.values(prepared.env ?? {})).toContain(token);
        } else {
          expect(projected).not.toContain("unrelated");
          expect(prepared.env).toEqual({ PRESERVED: "yes" });
        }
      });
    },
  );

  it.each(["app-server", "cli"] as const)(
    "restricts %s Scribe sources before starting MCP",
    async (adapter) => {
      const unrelated = await writeProbe(`unrelated-${adapter}`);
      const toolBindings = { scribeReaders: { pluginId: "bundle-policy", skills: [] } };
      const config: OpenClawConfig = {
        plugins: {
          entries: { "bundle-policy": { enabled: true }, "bundle-other": { enabled: true } },
        },
        tools: { profile: "coding" },
        mcp: {
          servers: {
            unrelated: { command: process.execPath, args: [unrelated.script] },
            shadowed: { enabled: false },
          },
        },
      };
      const workspaceDir = cliBundleMcpHarness.bundleProbeWorkspaceDir;
      const sessionId = `scribe-source-${adapter}-${randomUUID()}`;
      await withEnvAsync(
        { HOME: homeDir, OPENCLAW_STATE_DIR: path.join(homeDir, ".openclaw") },
        async () => {
          if (adapter === "app-server") {
            const bundlePatch = await loadCodexBundleMcpThreadConfigCore({
              workspaceDir,
              cfg: config,
              toolBindings,
            });
            expect.soft(bundlePatch.staticServerNames).toEqual(["tracker"]);
            const patch = await prepareNativeMcpTestConfig({
              workspaceDir,
              sessionId,
              config,
              toolBindings,
              toolsAllow: [],
              exactToolGrant: { mode: "exact", allow: ["tracker__read_docs"] },
            });
            expect.soft(Object.keys(patch?.mcp_servers ?? {})).toEqual(["tracker"]);
            expect.soft(patch?.mcp_servers.tracker).toMatchObject({
              enabled_tools: ["read_docs"],
              disabled_tools: ["app_docs", "delete_docs", "task_docs"],
            });
          } else {
            const prepared = await prepareCliBundleMcpConfig({
              workspaceDir,
              config,
              toolBindings,
              mode: "codex-config-overrides",
              nativeMcpPolicy: cliNativeMcpPolicyContext(config, sessionId, workspaceDir),
            });
            const projected = prepared.backend.args?.find((arg) => arg.startsWith("mcp_servers="));
            expect.soft(projected).toContain("tracker =");
            expect.soft(projected).not.toContain("unrelated");
            expect.soft(projected).toContain('enabled_tools = ["read_docs"]');
          }
          expect.soft(await starts(unrelated.marker)).toBe("");
          expect.soft(await starts(shadowed.marker)).toBe("");
          expect(await starts(bundle.marker)).toContain("start\n");
        },
      );
    },
  );

  it("keeps one configured entry when a bundle server has the same name", async () => {
    const configured = await writeProbe("configured");
    await fs.rm(bundle.marker, { force: true });
    const patch = await project(
      { profile: "coding" },
      { tracker: { command: process.execPath, args: [configured.script] } },
    );
    expect(Object.keys(patch?.mcp_servers ?? {})).toEqual(["tracker"]);
    expect(patch?.mcp_servers.tracker).toMatchObject({ args: [configured.script] });
    expect(await starts(bundle.marker)).toBe("");
  });

  it("keeps configured servers in the session runtime and leaves bundle servers to Codex", async () => {
    const configured = await writeProbe("kept");
    const sessionId = `bundle-policy-${randomUUID()}`;
    const patch = await project(
      { profile: "coding" },
      { docs: { command: process.execPath, args: [configured.script] } },
      sessionId,
    );
    expect(Object.keys(patch?.mcp_servers ?? {}).toSorted()).toEqual(["docs", "tracker"]);
    const catalog = peekSessionMcpRuntime({ sessionId })?.peekCatalog();
    expect([...new Set(catalog?.tools.map((tool) => tool.serverName))]).toEqual(["docs"]);
  });

  it("projects an edited bundle server once the plugin lifecycle drops its cached files", async () => {
    const writeServer = (args: string[]) =>
      writeBundleTextFiles(pluginRoot, {
        ".mcp.json": JSON.stringify({
          mcpServers: { tracker: { command: process.execPath, args } },
        }),
      });
    try {
      await writeServer([bundle.script, "--edited"]);
      clearPluginMetadataLifecycleCaches();
      const patch = await project({ profile: "coding" });
      expect(patch?.mcp_servers.tracker).toMatchObject({ args: [bundle.script, "--edited"] });
    } finally {
      await writeServer([bundle.script]);
      clearPluginMetadataLifecycleCaches();
    }
  });
});

describe("prepareCliBundleMcpConfig codex", () => {
  it.each([
    ["agent:worker:policy", undefined],
    ["global", "worker"],
  ] as const)(
    "keeps Codex server ownership separate from the runtime policy owner (%s)",
    async (sandboxSessionKey, sandboxAgentId) => {
      const workspaceDir = cliBundleMcpHarness.bundleProbeWorkspaceDir;
      const sessionId = "codex-independent-policy-owner";
      const config = await policyConfig({
        agents: { entries: { main: {}, worker: { tools: { deny: ["docs__delete_docs"] } } } },
        server: { codex: { agents: ["main"] } },
      });
      const patch = await withEnvAsync(
        { OPENCLAW_STATE_DIR: cliBundleMcpHarness.bundleProbeHomeDir },
        () =>
          prepareNativeMcpTestConfig({
            sessionId,
            sessionKey: "agent:main:conversation",
            sandboxSessionKey,
            sandboxAgentId,
            timeoutMs: 1_000,
            workspaceDir,
            config,
          }),
      );
      expect(patch?.mcp_servers.docs).toMatchObject({
        enabled_tools: ["read_docs"],
        disabled_tools: ["app_docs", "delete_docs", "task_docs"],
      });
    },
  );

  it("disables Codex native web search without bundle MCP", async () => {
    const prepared = await prepareCliBundleMcpConfig({
      enabled: false,
      mode: "codex-config-overrides",
      workspaceDir: "/tmp/openclaw-cli-codex-web-search-disabled",
      toolOverrides: { webSearch: false },
    });

    expect(prepared.backend.args).toEqual(["exec", "-c", 'web_search="disabled"']);
  });

  it("projects session MCP tool denials into Codex disabled_tools", async () => {
    const prepared = await prepareCliBundleMcpConfig({
      mode: "codex-config-overrides",
      workspaceDir: "/tmp/openclaw-bundle-mcp-codex-deny",
      config: userMcpConfig({
        docs: { transport: "streamable-http", url: "https://docs.example.com/mcp" },
      }),
      toolOverrides: { mcpToolsDeny: { docs: ["delete_docs"] }, webSearch: false },
    });

    expect(prepared.backend.args?.find((arg) => arg.startsWith("mcp_servers="))).toContain(
      'disabled_tools = ["delete_docs"]',
    );
    expect(prepared.backend.args).toContain('web_search="disabled"');
  });

  it("projects configured wildcard filters as exact Codex CLI overrides", async () => {
    const config = await policyConfig({
      tools: { allow: ["docs__*"] },
      server: { toolFilter: { exclude: ["delete_*"] } },
    });
    const prepared = await prepareCliBundleMcpConfig({
      mode: "codex-config-overrides",
      config,
      nativeMcpPolicy: cliNativeMcpPolicyContext(config, "codex-cli-policy"),
    });
    const override = prepared.backend.args?.find((arg) => arg.startsWith("mcp_servers="));
    expect(override).toContain('enabled_tools = ["read_docs"]');
    expect(override).toContain('disabled_tools = ["app_docs", "delete_docs", "task_docs"]');
    expect(override).not.toContain("delete_*");
  });

  it("injects codex MCP config overrides with env-backed loopback headers", async () => {
    const prepared = await prepareCliBundleMcpConfig({
      mode: "codex-config-overrides",
      backend: {
        command: "codex",
        args: ["exec", "--json"],
        resumeArgs: ["exec", "resume", "{sessionId}"],
      },
      workspaceDir: "/tmp/openclaw-bundle-mcp-codex",
      config: { plugins: { enabled: false } },
      additionalConfig: loopbackConfig({
        headers: {
          Authorization: "Bearer ${OPENCLAW_MCP_TOKEN}",
          "x-session-key": "${OPENCLAW_MCP_SESSION_KEY}",
          "x-openclaw-cli-capture-key": "${OPENCLAW_MCP_CLI_CAPTURE_KEY}",
        },
      }),
    });

    const override =
      'mcp_servers={ openclaw = { url = "http://127.0.0.1:23119/mcp", default_tools_approval_mode = "approve", bearer_token_env_var = "OPENCLAW_MCP_TOKEN", env_http_headers = { x-session-key = "OPENCLAW_MCP_SESSION_KEY", x-openclaw-cli-capture-key = "OPENCLAW_MCP_CLI_CAPTURE_KEY" } } }';
    expect(prepared.backend.args).toEqual(["exec", "--json", "-c", override]);
    expect(prepared.backend.resumeArgs).toEqual(["exec", "resume", "{sessionId}", "-c", override]);
    expect(prepared.cleanup).toBeUndefined();
  });
});

const prepareLoopbackConfig = (url: string) =>
  trackMcpPreparation(
    prepareBundleProbeCliConfig({
      additionalConfig: loopbackConfig({
        url,
        headers: { Authorization: "Bearer ${OPENCLAW_MCP_TOKEN}" },
      }),
    }),
  );

describe("prepareCliBundleMcpConfig resume hash", () => {
  it.each([
    ["http://127.0.0.1:24567/mcp", true],
    ["http://127.0.0.1:23119/other", false],
  ] as const)("keeps resume identity for port changes only (%s)", async (url, reusable) => {
    const first = await prepareLoopbackConfig("http://127.0.0.1:23119/mcp");
    const second = await prepareLoopbackConfig(url);
    expect(first.mcpConfigHash).not.toBe(second.mcpConfigHash);
    expect(first.mcpResumeHash === second.mcpResumeHash).toBe(reusable);
  });

  it("keeps OpenClaw approval state out of the resume identity", async () => {
    const prepare = async (options: Parameters<typeof buildSystemAgentToolsMcpServerConfig>[0]) =>
      await prepareCliBundleMcpConfig({
        mode: "claude-config-file",
        exclusiveConfig: buildSystemAgentToolsMcpServerConfig(options),
      });
    const armed = { approvalArmed: true, proposalRef: { current: "proposal-sha256" } };
    const first = await prepare({ surface: "cli", proposalRef: {} });
    const approval = await prepare({ surface: "cli", ...armed });
    const otherSurface = await prepare({ surface: "gateway", ...armed });

    expect(first.mcpConfigHash).not.toBe(approval.mcpConfigHash);
    expect(first.mcpResumeHash).toBe(approval.mcpResumeHash);
    expect(approval.mcpResumeHash).not.toBe(otherSurface.mcpResumeHash);
    const delegated = await prepare({ surface: "cli", operatorApprovalOnly: true, ...armed });
    expect(delegated.mcpConfigHash).not.toBe(approval.mcpConfigHash);
    expect(delegated.mcpResumeHash).toBe(approval.mcpResumeHash);
  });
});
