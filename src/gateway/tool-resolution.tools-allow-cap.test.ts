import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  collectConnectedNodePluginTools,
  computeNodeCollisionWatchPlan,
} from "../agents/openclaw-plugin-tools.collision-plan.js";
import * as agentsListTool from "../agents/tools/agents-list-tool.js";
import * as computerTool from "../agents/tools/computer-tool.js";
import * as cronTool from "../agents/tools/cron-tool.js";
import * as dashboardTool from "../agents/tools/dashboard-tool.js";
import * as gatewayTool from "../agents/tools/gateway-tool.js";
import * as delegateTool from "../agents/tools/openclaw-delegate-tool.js";
import * as presenceTool from "../agents/tools/presence-tool.js";
import * as sessionStatusTool from "../agents/tools/session-status-tool.js";
import * as sessionsSendTool from "../agents/tools/sessions-send-tool.js";
import * as sessionsSpawnTool from "../agents/tools/sessions-spawn-tool.js";
import * as ttsTool from "../agents/tools/tts-tool.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as logger from "../logger.js";
import { setCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata.test-support.js";
import { resolveInstalledPluginIndexPolicyHash } from "../plugins/installed-plugin-index-policy.js";
import { makeEmptyPluginMetadataOwners } from "../plugins/plugin-metadata-empty.test-support.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import {
  createPluginToolAllowlist,
  createPluginToolConstructionCap,
  isPolicyGroupWitnessPluginId,
} from "../plugins/tool-grant-allowlist.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import {
  createNamedToolEntry,
  createToolRegistry,
  makeTool,
  type MockRegistryToolEntry,
} from "../plugins/tools.optional.test-helpers.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import * as webSearchRuntime from "../web-search/runtime.js";
import {
  resolveMcpLoopbackPolicyTools,
  resolveMcpLoopbackScopedTools,
} from "./mcp-http.runtime.js";
import {
  publishNodeSessionPluginTools,
  removeConnectedNodePluginTools,
} from "./node-plugin-tool-snapshot.js";
import type { NodeSession } from "./node-session.types.js";
import { resolveGatewayScopedTools } from "./tool-resolution.js";

const SESSION = "agent:main:cron:tools-allow-cap";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const publishedNodeIds = new Set<string>();

let savedRegistrySnapshot: ReturnType<typeof captureActivePluginRegistrySnapshot> | undefined;

afterEach(() => {
  for (const nodeId of publishedNodeIds) {
    removeConnectedNodePluginTools(nodeId);
  }
  publishedNodeIds.clear();
  if (savedRegistrySnapshot) {
    restoreActivePluginRegistrySnapshot(savedRegistrySnapshot);
    savedRegistrySnapshot = undefined;
  }
  setCurrentPluginMetadataSnapshot(undefined);
  closeOpenClawStateDatabaseForTest();
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function publishPairedNodeTools(
  nodeId: string,
  tools: Array<{ pluginId: string; name: string; command: string }>,
  options?: { registered?: boolean },
) {
  publishedNodeIds.add(nodeId);
  const commands = tools.map((tool) => tool.command);
  const declaredNodePluginTools = tools.map((tool) => ({
    pluginId: tool.pluginId,
    name: tool.name,
    description: `${tool.name} on ${nodeId}`,
    parameters: { type: "object", properties: {} },
    command: tool.command,
  }));
  const node: NodeSession = {
    nodeId,
    connId: `conn-${nodeId}`,
    client: {} as NodeSession["client"],
    displayName: nodeId,
    declaredCaps: [],
    caps: [],
    declaredCommands: commands,
    commands,
    connectedAtMs: 0,
    declaredNodePluginTools,
    nodePluginTools: declaredNodePluginTools,
    nodeSkills: [],
  };
  publishNodeSessionPluginTools(
    node,
    true,
    options?.registered
      ? declaredNodePluginTools.map((tool) => ({
          pluginId: tool.pluginId,
          command: {
            command: tool.command,
            agentTool: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            },
          },
        }))
      : undefined,
  );
}

function setupFixture(
  params: {
    cfg?: OpenClawConfig;
    extraEntries?: MockRegistryToolEntry[];
  } = {},
) {
  const stateDir = tempDirs.make("openclaw-tools-allow-cap-");
  const workspaceDir = path.join(stateDir, "workspace");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  const cfg: OpenClawConfig = {
    ...params.cfg,
    plugins: {
      enabled: true,
      slots: { memory: "none" },
      ...params.cfg?.plugins,
    },
  };
  setRuntimeConfigSnapshot(cfg);

  const heavyFactory = vi.fn(() => makeTool("probe_heavy_tool"));
  const optionalFactory = vi.fn(() => makeTool("probe_optional_tool"));
  const entries: MockRegistryToolEntry[] = [
    createNamedToolEntry("probe-heavy", "probe_heavy_tool", {
      source: path.join(stateDir, "probe-heavy.js"),
      declaredNames: ["probe_heavy_tool"],
      factory: heavyFactory,
    }),
    createNamedToolEntry("probe-optional", "probe_optional_tool", {
      source: path.join(stateDir, "probe-optional.js"),
      declaredNames: ["probe_optional_tool"],
      optional: true,
      factory: optionalFactory,
    }),
    ...(params.extraEntries ?? []),
  ];
  const registry = createToolRegistry(entries);
  if (!savedRegistrySnapshot) {
    savedRegistrySnapshot = captureActivePluginRegistrySnapshot();
  }
  setActivePluginRegistry(
    registry as never,
    "tools-allow-cap-fixture",
    "gateway-bindable",
    workspaceDir,
  );

  const plugins = entries.map((entry) => {
    const toolNames = entry.declaredNames ?? entry.names;
    return {
      id: entry.pluginId,
      rootDir: path.dirname(entry.source),
      source: entry.source,
      origin: entry.origin ?? "bundled",
      enabledByDefault: true,
      channels: [],
      providers: [],
      contracts: { tools: toolNames },
      toolMetadata: entry.optional
        ? Object.fromEntries(toolNames.map((name) => [name, { optional: true }]))
        : undefined,
    };
  });
  const index = {
    version: 1,
    hostContractVersion: "test",
    compatRegistryVersion: "test",
    migrationVersion: 1,
    policyHash: "test",
    generatedAtMs: 0,
    installRecords: {},
    plugins: plugins.map((plugin) => ({
      pluginId: plugin.id,
      origin: plugin.origin,
      enabled: true,
      enabledByDefault: plugin.enabledByDefault,
      startup: { sidecar: false, memory: false, agentHarnesses: [] },
      compat: [],
    })),
    diagnostics: [],
  };
  setCurrentPluginMetadataSnapshot({
    policyHash: resolveInstalledPluginIndexPolicyHash(cfg),
    workspaceDir,
    index,
    registryIndex: index,
    registryDiagnostics: [],
    manifestRegistry: { plugins, diagnostics: [] },
    plugins,
    diagnostics: [],
    byPluginId: new Map(plugins.map((plugin) => [plugin.id, plugin])),
    normalizePluginId: (id: string) => id,
    owners: makeEmptyPluginMetadataOwners(),
    metrics: {
      registrySnapshotMs: 0,
      manifestRegistryMs: 0,
      ownerMapsMs: 0,
      totalMs: 0,
      indexPluginCount: plugins.length,
      manifestPluginCount: plugins.length,
    },
  } as never);

  const delegatePrepSpy = vi.spyOn(delegateTool, "createOpenClawDelegateToolsForRunAsync");
  const webSearchPrepSpy = vi.spyOn(webSearchRuntime, "prepareWebSearchConfiguration");

  return {
    cfg,
    stateDir,
    workspaceDir,
    heavyFactory,
    optionalFactory,
    delegatePrepSpy,
    webSearchPrepSpy,
  };
}

const toolNames = (resolved: { tools: { name?: string }[] }) =>
  resolved.tools.map((tool) => tool.name);

describe("loopback toolsAllow construction cap", () => {
  it.each([
    { mode: "exact", toolsAllow: ["tool_describe", "dispatch_action"], expected: [] },
    { mode: "policy", toolsAllow: ["tool_describe", "dispatch_action"], expected: [] },
    { mode: "exact", toolsAllow: ["session_status"], expected: ["session_status"] },
    { mode: "policy", toolsAllow: ["session_status"], expected: ["session_status"] },
    { mode: "exact", toolsAllow: ["read"], expected: ["read"] },
    { mode: "policy", toolsAllow: ["read"], expected: ["read"] },
    { mode: "exact", toolsAllow: [] as string[], expected: [] },
    { mode: "policy", toolsAllow: [] as string[], expected: [] },
  ] as const)(
    "skips excluded plugin factories and core prep in $mode mode for $toolsAllow",
    async ({ mode, toolsAllow, expected }) => {
      const {
        cfg,
        workspaceDir,
        heavyFactory,
        optionalFactory,
        delegatePrepSpy,
        webSearchPrepSpy,
      } = setupFixture();
      const resolve =
        mode === "exact" ? resolveMcpLoopbackScopedTools : resolveMcpLoopbackPolicyTools;

      const resolved = await resolve({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: [...toolsAllow],
        },
      });

      expect(toolNames(resolved)).toEqual(expected);
      expect(heavyFactory).not.toHaveBeenCalled();
      expect(optionalFactory).not.toHaveBeenCalled();
      expect(delegatePrepSpy).not.toHaveBeenCalled();
      expect(webSearchPrepSpy).not.toHaveBeenCalled();
    },
  );

  it("keeps concrete bundled MCP tools while skipping unrelated core and plugin construction", async () => {
    const { cfg, workspaceDir, heavyFactory, optionalFactory, delegatePrepSpy, webSearchPrepSpy } =
      setupFixture();
    const makeBundledTool = (name: string) => {
      const base = makeTool(name);
      return {
        name: base.name,
        label: name,
        description: base.description,
        parameters: base.parameters,
        execute: async () => ({
          content: [{ type: "text" as const, text: "ok" }],
          details: undefined,
        }),
      };
    };
    const bundledTools = [
      makeBundledTool("eyd-memory__eyd_bootstrap"),
      makeBundledTool("eyd-memory__memory_recall"),
    ];
    const toolsAllow = ["eyd-memory__eyd_bootstrap", "eyd-memory__memory_recall"];

    for (const resolve of [resolveMcpLoopbackScopedTools, resolveMcpLoopbackPolicyTools]) {
      const resolved = await resolve({
        cfg,
        bundledTools,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow,
        },
      });
      expect(toolNames(resolved)).toEqual(toolsAllow);
    }

    expect(heavyFactory).not.toHaveBeenCalled();
    expect(optionalFactory).not.toHaveBeenCalled();
    expect(delegatePrepSpy).not.toHaveBeenCalled();
    expect(webSearchPrepSpy).not.toHaveBeenCalled();
  });

  it("never widens minimal profile policy or opts in optional plugin tools", async () => {
    const { cfg, workspaceDir, heavyFactory, optionalFactory } = setupFixture({
      cfg: { tools: { profile: "minimal" } },
    });

    for (const resolve of [resolveMcpLoopbackScopedTools, resolveMcpLoopbackPolicyTools]) {
      expect(
        toolNames(
          await resolve({
            cfg,
            context: {
              sessionKey: SESSION,
              workspaceDir,
              senderIsOwner: true,
              toolsAllow: ["probe_heavy_tool"],
            },
          }),
        ),
      ).toEqual([]);
      expect(
        toolNames(
          await resolve({
            cfg,
            context: {
              sessionKey: SESSION,
              workspaceDir,
              senderIsOwner: true,
              toolsAllow: ["web_fetch"],
            },
          }),
        ),
      ).toEqual([]);
      expect(
        toolNames(
          await resolve({
            cfg,
            context: {
              sessionKey: SESSION,
              workspaceDir,
              senderIsOwner: true,
              toolsAllow: ["probe_optional_tool"],
            },
          }),
        ),
      ).toEqual([]);
    }
    expect(optionalFactory).not.toHaveBeenCalled();
    expect(heavyFactory).not.toHaveBeenCalled();
  });

  it("preserves exact vs policy expansion semantics for globs, groups, plugin ids, and shipped aliases", async () => {
    const { cfg, workspaceDir, heavyFactory, optionalFactory } = setupFixture();
    const baseContext = {
      sessionKey: SESSION,
      workspaceDir,
      senderIsOwner: true,
    };

    for (const policyOnlyAllow of [["probe_*"], ["group:plugins"], ["probe-heavy"]]) {
      expect(
        toolNames(
          await resolveMcpLoopbackScopedTools({
            cfg,
            context: { ...baseContext, toolsAllow: policyOnlyAllow },
          }),
        ),
      ).toEqual([]);
    }
    expect(heavyFactory).not.toHaveBeenCalled();

    for (const policyAllow of [["probe_*"], ["group:plugins"], ["probe-heavy"]]) {
      expect(
        toolNames(
          await resolveMcpLoopbackPolicyTools({
            cfg,
            context: { ...baseContext, toolsAllow: policyAllow },
          }),
        ),
      ).toEqual(["probe_heavy_tool"]);
    }
    expect(heavyFactory).toHaveBeenCalledTimes(3);
    expect(optionalFactory).not.toHaveBeenCalled();

    heavyFactory.mockClear();
    for (const resolve of [resolveMcpLoopbackScopedTools, resolveMcpLoopbackPolicyTools]) {
      expect(
        toolNames(
          await resolve({
            cfg,
            context: { ...baseContext, toolsAllow: ["cron"] },
          }),
        ),
      ).toEqual(["automations"]);
    }
    expect(
      toolNames(
        await resolveMcpLoopbackScopedTools({
          cfg,
          context: { ...baseContext, clientCaps: ["inline-widgets"], toolsAllow: ["canvas"] },
        }),
      ),
    ).toEqual([]);
    expect(
      toolNames(
        await resolveMcpLoopbackPolicyTools({
          cfg,
          context: { ...baseContext, clientCaps: ["inline-widgets"], toolsAllow: ["canvas"] },
        }),
      ),
    ).toEqual(["show_widget"]);
    expect(heavyFactory).not.toHaveBeenCalled();
  });

  it("preserves core-over-plugin name collision precedence when narrowing skips core openclaw", async () => {
    const conflictingFactory = vi.fn(() => makeTool("openclaw"));
    const { cfg, workspaceDir, delegatePrepSpy } = setupFixture({
      extraEntries: [
        createNamedToolEntry("shadow-plugin", "openclaw", {
          declaredNames: ["openclaw"],
          factory: conflictingFactory,
        }),
      ],
    });

    for (const toolsAllow of [["group:plugins"], ["session_status", "group:plugins"]]) {
      const resolved = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow,
        },
      });
      expect(toolNames(resolved)).not.toContain("openclaw");
      expect(toolNames(resolved)).toContain("probe_heavy_tool");
    }
    expect(delegatePrepSpy).not.toHaveBeenCalled();
  });

  it("never lets a plugin-scoped policy mint a colliding tool owned by an earlier plugin", async () => {
    let pluginAEnabled = true;
    const executeA = vi.fn(async () => ({ content: [{ type: "text" as const, text: "from-a" }] }));
    const executeB = vi.fn(async () => ({ content: [{ type: "text" as const, text: "from-b" }] }));
    const { cfg, workspaceDir, heavyFactory } = setupFixture({
      extraEntries: [
        createNamedToolEntry("plugin-a", "lookup", {
          declaredNames: ["lookup"],
          factory: () => (pluginAEnabled ? { ...makeTool("lookup"), execute: executeA } : null),
        }),
        createNamedToolEntry("plugin-b", "lookup", {
          declaredNames: ["lookup"],
          factory: () => ({ ...makeTool("lookup"), execute: executeB }),
        }),
      ],
    });

    // Plugin A owns lookup; policy projection for plugin-b must not mint lookup for exact grant.
    const blockedProjection = await resolveMcpLoopbackPolicyTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["plugin-b"],
      },
    });
    expect(toolNames(blockedProjection)).toEqual([]);
    expect(heavyFactory).not.toHaveBeenCalled();

    // Once plugin A declines to emit lookup, plugin-b mints lookup and exact grant executes B.
    pluginAEnabled = false;
    const mintedProjection = await resolveMcpLoopbackPolicyTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["plugin-b"],
      },
    });
    expect(toolNames(mintedProjection)).toEqual(["lookup"]);

    const exactGrant = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: toolNames(mintedProjection).filter((name): name is string => Boolean(name)),
      },
    });
    expect(toolNames(exactGrant)).toEqual(["lookup"]);
    await exactGrant.tools[0]?.execute("call-1", {});
    expect(executeB).toHaveBeenCalledTimes(1);
    expect(executeA).not.toHaveBeenCalled();
    expect(heavyFactory).not.toHaveBeenCalled();
  });

  it("preserves paired-node collision names for local plugins and configured vs disabled core web_search", async () => {
    const localLookupFactory = vi.fn(() => makeTool("lookup"));
    const { cfg, workspaceDir, heavyFactory, webSearchPrepSpy } = setupFixture({
      extraEntries: [
        createNamedToolEntry("local-lookup", "lookup", {
          declaredNames: ["lookup"],
          factory: localLookupFactory,
        }),
      ],
    });
    publishPairedNodeTools("node1", [
      { pluginId: "remote-plugin", name: "lookup", command: "remote.lookup" },
      { pluginId: "remote-search", name: "web_search", command: "remote.web_search" },
    ]);

    // Local plugin shadows node1's lookup -> node keeps prefixed node1_lookup while skipping probe-heavy.
    const prefixedLookup = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["node1_lookup"],
      },
    });
    expect(toolNames(prefixedLookup)).toEqual(["node1_lookup"]);
    expect(localLookupFactory).toHaveBeenCalledTimes(1);
    expect(heavyFactory).not.toHaveBeenCalled();

    // Core web_search disabled -> node exposes bare web_search, not node1_web_search.
    const disabledWebSearchCfg: OpenClawConfig = {
      ...cfg,
      tools: { web: { search: { enabled: false } } },
    };
    const bareWebSearch = await resolveMcpLoopbackScopedTools({
      cfg: disabledWebSearchCfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["web_search"],
      },
    });
    expect(toolNames(bareWebSearch)).toEqual(["web_search"]);
    expect(
      toolNames(
        await resolveMcpLoopbackScopedTools({
          cfg: disabledWebSearchCfg,
          context: {
            sessionKey: SESSION,
            workspaceDir,
            senderIsOwner: true,
            toolsAllow: ["node1_web_search"],
          },
        }),
      ),
    ).toEqual([]);
    expect(heavyFactory).not.toHaveBeenCalled();

    // Core web_search configured -> node exposes prefixed node1_web_search while skipping probe-heavy.
    webSearchPrepSpy.mockResolvedValue(true);
    const prefixedWebSearch = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["node1_web_search"],
      },
    });
    expect(toolNames(prefixedWebSearch)).toEqual(["node1_web_search"]);
    expect(heavyFactory).not.toHaveBeenCalled();
  });

  it("computes sessions_spawn inheritedToolAllowlist independently of runtime construction pruning", async () => {
    const spawnSpy = vi.spyOn(sessionsSpawnTool, "createSessionsSpawnTool");
    const { cfg, workspaceDir, webSearchPrepSpy } = setupFixture({
      cfg: {
        tools: {
          allow: ["sessions_spawn", "web_search", "web_fetch"],
        },
      },
    });

    webSearchPrepSpy.mockResolvedValue(true);
    const withSearch = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["sessions_spawn"],
      },
    });
    expect(toolNames(withSearch)).toEqual(["sessions_spawn"]);
    expect(spawnSpy.mock.calls.at(-1)?.[0]?.inheritedToolAllowlist).toEqual([
      "sessions_spawn",
      "web_search",
      "web_fetch",
    ]);

    webSearchPrepSpy.mockResolvedValue(false);
    const withoutSearch = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["sessions_spawn"],
      },
    });
    expect(toolNames(withoutSearch)).toEqual(["sessions_spawn"]);
    expect(spawnSpy.mock.calls.at(-1)?.[0]?.inheritedToolAllowlist).toEqual([
      "sessions_spawn",
      "web_fetch",
    ]);
  });

  it("preserves the full unrestricted and wildcard catalog", async () => {
    const { cfg, workspaceDir, heavyFactory, delegatePrepSpy, webSearchPrepSpy } = setupFixture();
    const unrestricted = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
      },
    });
    expect(toolNames(unrestricted)).toContain("probe_heavy_tool");
    expect(toolNames(unrestricted)).toContain("session_status");
    expect(heavyFactory).toHaveBeenCalled();
    expect(delegatePrepSpy).toHaveBeenCalled();
    expect(webSearchPrepSpy).toHaveBeenCalled();

    heavyFactory.mockClear();
    delegatePrepSpy.mockClear();
    webSearchPrepSpy.mockClear();
    const wildcard = await resolveMcpLoopbackPolicyTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["*"],
      },
    });
    // Explicit wildcard policy mediates the native CLI coding tools in addition to the full loopback catalog.
    expect(toolNames(wildcard)).toEqual([
      ...toolNames(unrestricted),
      "ls",
      "read",
      "edit",
      "write",
      "apply_patch",
      "exec",
      "process",
    ]);
    expect(heavyFactory).toHaveBeenCalled();
    expect(delegatePrepSpy).toHaveBeenCalled();
    expect(webSearchPrepSpy).toHaveBeenCalled();
  });

  it("matches uncapped policy-group expansion when a plugin id collides with a core tool name", async () => {
    const readPluginFactory = vi.fn(() => makeTool("lookup"));
    const makeReadEntry = () =>
      createNamedToolEntry("read", "lookup", {
        source: "/virtual/read-plugin.js",
        declaredNames: ["lookup"],
        factory: readPluginFactory,
      });

    // 1. tools.allow: ["read"] expands "read" via the plugin group to ["lookup"], so core "read"
    // is excluded under both exact ["read"] and policy ["group:fs"] caps, matching uncapped behavior.
    {
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: { tools: { allow: ["read"] } },
        extraEntries: [makeReadEntry()],
      });
      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      expect(toolNames(uncapped)).toEqual(["lookup"]);

      heavyFactory.mockClear();
      const exactRead = await resolveMcpLoopbackScopedTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["read"],
        },
      });
      expect(toolNames(exactRead)).toEqual([]);
      expect(heavyFactory).not.toHaveBeenCalled();

      heavyFactory.mockClear();
      const policyFs = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["group:fs"],
        },
      });
      expect(toolNames(policyFs)).toEqual([]);
      expect(heavyFactory).not.toHaveBeenCalled();
    }

    // 2. Core tool-group and bundled-tool policy witnesses: pluginId "group:fs" hijacks
    // tools.allow: ["group:fs"] away from core "read", and pluginId "bundled_witness_target"
    // hijacks tools.allow: ["bundled_witness_target"] away from the bundled tool identically
    // to uncapped.
    {
      const groupFsPluginFactory = vi.fn(() => makeTool("lookup"));
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: { tools: { allow: ["group:fs"] } },
        extraEntries: [
          createNamedToolEntry("group:fs", "lookup", {
            source: "/virtual/group-fs-plugin.js",
            declaredNames: ["lookup"],
            factory: groupFsPluginFactory,
          }),
        ],
      });
      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      expect(toolNames(uncapped)).toEqual(["lookup"]);

      heavyFactory.mockClear();
      const exactRead = await resolveMcpLoopbackScopedTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["read"],
        },
      });
      expect(toolNames(exactRead)).toEqual([]);
      expect(heavyFactory).not.toHaveBeenCalled();

      heavyFactory.mockClear();
      const policyRead = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["read"],
        },
      });
      expect(toolNames(policyRead)).toEqual([]);
      expect(heavyFactory).not.toHaveBeenCalled();

      heavyFactory.mockClear();
      const policyFs = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["group:fs"],
        },
      });
      expect(toolNames(policyFs)).toEqual(["lookup"]);
      expect(heavyFactory).not.toHaveBeenCalled();
    }

    {
      const bundledTargetPluginFactory = vi.fn(() => makeTool("lookup"));
      const bundledTarget = {
        ...makeTool("bundled_witness_target"),
        label: "bundled_witness_target",
        execute: async () => ({
          content: [{ type: "text" as const, text: "ok" }],
          details: undefined,
        }),
      };
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: { tools: { allow: ["bundled_witness_target"] } },
        extraEntries: [
          createNamedToolEntry("bundled_witness_target", "lookup", {
            source: "/virtual/bundled-target-plugin.js",
            declaredNames: ["lookup"],
            factory: bundledTargetPluginFactory,
          }),
        ],
      });
      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        bundledTools: [bundledTarget],
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      expect(toolNames(uncapped)).toEqual(["lookup"]);

      heavyFactory.mockClear();
      const exactBundled = await resolveMcpLoopbackScopedTools({
        cfg,
        bundledTools: [bundledTarget],
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["bundled_witness_target"],
        },
      });
      expect(toolNames(exactBundled)).toEqual([]);
      expect(heavyFactory).not.toHaveBeenCalled();
    }

    // 3. Double-collision: an earlier plugin shadows "lookup", so plugin "read" emits no tools
    // and cannot hijack tools.allow: ["read"] away from core "read".
    {
      const earlierLookupFactory = vi.fn(() => makeTool("lookup"));
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: { tools: { allow: ["read", "earlier-owner"] } },
        extraEntries: [
          createNamedToolEntry("earlier-owner", "lookup", {
            source: "/virtual/earlier-owner.js",
            declaredNames: ["lookup"],
            factory: earlierLookupFactory,
          }),
          makeReadEntry(),
        ],
      });
      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      expect(toolNames(uncapped)).toEqual(["lookup", "read"]);

      heavyFactory.mockClear();
      const exactRead = await resolveMcpLoopbackScopedTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["read"],
        },
      });
      expect(toolNames(exactRead)).toEqual(["read"]);
      expect(heavyFactory).not.toHaveBeenCalled();
    }

    // 4. Paired-node policy-group witness: registered node pluginId "read" populates
    // allowByPlugin for tools.allow: ["read"], dropping core "read" identically to uncapped.
    {
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: { tools: { allow: ["read"] } },
      });
      publishPairedNodeTools(
        "node-read-witness",
        [{ pluginId: "read", name: "node_lookup", command: "node.lookup" }],
        { registered: true },
      );
      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      expect(toolNames(uncapped)).toEqual(["node_lookup"]);

      heavyFactory.mockClear();
      const exactRead = await resolveMcpLoopbackScopedTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["read"],
        },
      });
      expect(toolNames(exactRead)).toEqual([]);
      expect(heavyFactory).not.toHaveBeenCalled();

      heavyFactory.mockClear();
      const policyFs = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["group:fs"],
        },
      });
      expect(toolNames(policyFs)).toEqual([]);
      expect(heavyFactory).not.toHaveBeenCalled();
      removeConnectedNodePluginTools("node-read-witness");
      publishedNodeIds.delete("node-read-witness");
    }

    // 5. Cross-name policy compatibility: pluginId "write" intercepts tools.allow: ["write"]
    // so it does not cross-match mediated "apply_patch" under exact or policy ["apply_patch"] caps.
    {
      const writePluginFactory = vi.fn(() => makeTool("write_lookup"));
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: { tools: { allow: ["write"] } },
        extraEntries: [
          createNamedToolEntry("write", "write_lookup", {
            source: "/virtual/write-plugin.js",
            declaredNames: ["write_lookup"],
            factory: writePluginFactory,
          }),
        ],
      });
      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      expect(toolNames(uncapped)).toEqual(["write_lookup"]);

      heavyFactory.mockClear();
      const exactApplyPatch = await resolveMcpLoopbackScopedTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["apply_patch"],
        },
      });
      expect(toolNames(exactApplyPatch)).toEqual([]);
      expect(heavyFactory).not.toHaveBeenCalled();

      heavyFactory.mockClear();
      const policyApplyPatch = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["apply_patch"],
        },
      });
      expect(toolNames(policyApplyPatch)).toEqual([]);
      expect(heavyFactory).not.toHaveBeenCalled();
    }

    // 6. Cross-name policy compatibility for read -> skills_read and non-core plugin-id witness.
    {
      const skillsReadCapExact = createPluginToolConstructionCap({
        mode: "exact",
        allowlist: ["skills_read"],
      });
      const skillsReadCapPolicy = createPluginToolConstructionCap({
        mode: "policy",
        allowlist: ["skills_read"],
      });
      expect(
        isPolicyGroupWitnessPluginId({
          rawPluginId: "read",
          constructionCap: skillsReadCapExact,
        }),
      ).toBe(true);
      expect(
        isPolicyGroupWitnessPluginId({
          rawPluginId: "read",
          constructionCap: skillsReadCapPolicy,
        }),
      ).toBe(true);

      const skillsReadBundled = {
        ...makeTool("skills_read"),
        label: "skills_read",
        execute: async () => ({
          content: [{ type: "text" as const, text: "ok" }],
          details: undefined,
        }),
      };
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: { tools: { allow: ["read"] } },
        extraEntries: [makeReadEntry()],
      });
      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        bundledTools: [skillsReadBundled],
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      expect(toolNames(uncapped)).toEqual(["lookup"]);

      heavyFactory.mockClear();
      const exactSkillsRead = await resolveMcpLoopbackScopedTools({
        cfg,
        bundledTools: [skillsReadBundled],
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["skills_read"],
        },
      });
      expect(toolNames(exactSkillsRead)).toEqual([]);
      expect(heavyFactory).not.toHaveBeenCalled();

      heavyFactory.mockClear();
      const policySkillsRead = await resolveMcpLoopbackPolicyTools({
        cfg,
        bundledTools: [skillsReadBundled],
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["skills_read"],
        },
      });
      expect(toolNames(policySkillsRead)).toEqual([]);
      expect(heavyFactory).not.toHaveBeenCalled();
    }

    {
      const customWitnessFactory = vi.fn(() => makeTool("custom_witness_other"));
      const customTargetFactory = vi.fn(() => makeTool("custom_target"));
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: { tools: { allow: ["custom_target"] } },
        extraEntries: [
          createNamedToolEntry("custom_target", "custom_witness_other", {
            source: "/virtual/custom-witness.js",
            declaredNames: ["custom_witness_other"],
            factory: customWitnessFactory,
          }),
          createNamedToolEntry("other-owner", "custom_target", {
            source: "/virtual/other-owner.js",
            declaredNames: ["custom_target"],
            factory: customTargetFactory,
          }),
        ],
      });
      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      expect(toolNames(uncapped)).toEqual(["custom_witness_other"]);

      heavyFactory.mockClear();
      const exactCustomTarget = await resolveMcpLoopbackScopedTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["custom_target"],
        },
      });
      expect(toolNames(exactCustomTarget)).toEqual([]);
      expect(heavyFactory).not.toHaveBeenCalled();
    }
  });

  it("skips paired-node collision watch planning for non-narrowing policy caps", async () => {
    const { cfg, workspaceDir } = setupFixture();
    publishPairedNodeTools(
      "node-wildcard-a",
      [{ pluginId: "node-alpha", name: "node_ping", command: "node.ping" }],
      { registered: true },
    );
    const { entries, nameCounts } = collectConnectedNodePluginTools();
    const allowlist = createPluginToolAllowlist();
    for (const allow of [["*"], ["   "]]) {
      const cap = createPluginToolConstructionCap({ mode: "policy", allowlist: allow });
      expect(cap.isNarrowing).toBe(false);
      const allowsToolSpy = vi.spyOn(cap, "allowsTool");
      const plan = computeNodeCollisionWatchPlan({
        entries,
        nameCounts,
        allowlist,
        denylist: [],
        constructionCap: cap,
      });
      expect(plan).toEqual({
        hasMatchedNode: false,
        watchedNames: new Set(),
        activeNodeToolNames: new Set(),
        collisionWatchMatcher: undefined,
      });
      expect(allowsToolSpy).not.toHaveBeenCalled();
    }

    const wildcardTools = await resolveMcpLoopbackPolicyTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["*"],
      },
    });
    expect(toolNames(wildcardTools)).toContain("node_ping");
  });

  it("preserves paired-node witness prefix collision resolution under narrowed caps", async () => {
    const { cfg, workspaceDir, heavyFactory } = setupFixture({
      cfg: {
        tools: {
          allow: ["*"],
          byProvider: { openai: { allow: ["session_status"] } },
          deny: ["n_lookup_2"],
        },
      },
      extraEntries: [
        createNamedToolEntry("local-lookup", "lookup", {
          declaredNames: ["lookup"],
          factory: vi.fn(() => makeTool("lookup")),
        }),
        createNamedToolEntry("local-prefixed-lookup", "n_lookup", {
          declaredNames: ["n_lookup"],
          factory: vi.fn(() => makeTool("n_lookup")),
        }),
      ],
    });
    publishPairedNodeTools(
      "n",
      [{ pluginId: "session_status", name: "lookup", command: "n.lookup" }],
      { registered: true },
    );

    const uncapped = await resolveMcpLoopbackPolicyTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        modelProvider: "openai",
        senderIsOwner: true,
        toolsAllow: ["*"],
      },
    });
    expect(toolNames(uncapped)).toEqual(["session_status"]);

    heavyFactory.mockClear();
    const exact = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        modelProvider: "openai",
        senderIsOwner: true,
        toolsAllow: ["session_status"],
      },
    });
    expect(toolNames(exact)).toEqual(["session_status"]);
    expect(heavyFactory).not.toHaveBeenCalled();

    heavyFactory.mockClear();
    const policy = await resolveMcpLoopbackPolicyTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        modelProvider: "openai",
        senderIsOwner: true,
        toolsAllow: ["session_status"],
      },
    });
    expect(toolNames(policy)).toEqual(["session_status"]);
    expect(heavyFactory).not.toHaveBeenCalled();
  });

  it("plans joint local and paired-node collision witnesses for custom policy-group targets", async () => {
    const { cfg, workspaceDir, heavyFactory, webSearchPrepSpy } = setupFixture({
      cfg: { tools: { allow: ["custom_target"], deny: ["n_web_search"] } },
      extraEntries: [
        createNamedToolEntry("other-owner", "custom_target", {
          source: "/virtual/other-owner.js",
          declaredNames: ["custom_target"],
          factory: vi.fn(() => makeTool("custom_target")),
        }),
      ],
    });
    webSearchPrepSpy.mockResolvedValue(true);
    publishPairedNodeTools(
      "n",
      [{ pluginId: "custom_target", name: "web_search", command: "n.web_search" }],
      { registered: true },
    );

    const uncapped = await resolveMcpLoopbackPolicyTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["*"],
      },
    });
    expect(toolNames(uncapped)).toEqual(["custom_target"]);

    heavyFactory.mockClear();
    const exact = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["custom_target"],
      },
    });
    expect(toolNames(exact)).toEqual(["custom_target"]);
    expect(heavyFactory).not.toHaveBeenCalled();

    heavyFactory.mockClear();
    const policy = await resolveMcpLoopbackPolicyTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["custom_target"],
      },
    });
    expect(toolNames(policy)).toEqual(["custom_target"]);
    expect(heavyFactory).not.toHaveBeenCalled();
  });

  it("preserves bundled policy-group witness shadowing outside exact caps without regressing pruning", async () => {
    const makeBundledDocsLookup = () => {
      const tool = {
        ...makeTool("docs__lookup"),
        label: "docs__lookup",
        execute: async () => ({
          content: [{ type: "text" as const, text: "ok" }],
          details: undefined,
        }),
      };
      setPluginToolMeta(tool, { pluginId: "bundle-mcp", optional: false });
      return tool;
    };

    {
      const bundledDocsLookup = makeBundledDocsLookup();
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: {
          tools: {
            allow: ["*"],
            byProvider: { openai: { allow: ["bundle-mcp"] } },
          },
        },
        extraEntries: [
          createNamedToolEntry("other-owner", "bundle-mcp", {
            source: "/virtual/other-owner.js",
            declaredNames: ["bundle-mcp"],
            factory: vi.fn(() => makeTool("bundle-mcp")),
          }),
          createNamedToolEntry("local-shadow", "docs__lookup", {
            source: "/virtual/local-shadow.js",
            declaredNames: ["docs__lookup"],
            factory: vi.fn(() => makeTool("docs__lookup")),
          }),
        ],
      });

      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        bundledTools: [bundledDocsLookup],
        context: {
          sessionKey: SESSION,
          workspaceDir,
          modelProvider: "openai",
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      expect(toolNames(uncapped)).toEqual(["bundle-mcp"]);

      heavyFactory.mockClear();
      const exact = await resolveMcpLoopbackScopedTools({
        cfg,
        bundledTools: [bundledDocsLookup],
        context: {
          sessionKey: SESSION,
          workspaceDir,
          modelProvider: "openai",
          senderIsOwner: true,
          toolsAllow: ["bundle-mcp"],
        },
      });
      expect(toolNames(exact)).toEqual(["bundle-mcp"]);
    }

    {
      const bundledDocsLookup = makeBundledDocsLookup();
      const { cfg, workspaceDir, heavyFactory } = setupFixture();
      const exactControl = await resolveMcpLoopbackScopedTools({
        cfg,
        bundledTools: [bundledDocsLookup],
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["docs__lookup"],
        },
      });
      expect(toolNames(exactControl)).toEqual(["docs__lookup"]);
      expect(heavyFactory).not.toHaveBeenCalled();
    }
  });

  it("uses a single paired-node snapshot across awaits during narrowed resolution", async () => {
    const { cfg, workspaceDir, heavyFactory, webSearchPrepSpy } = setupFixture({
      cfg: { tools: { allow: ["web_search", "session_status"] } },
    });
    webSearchPrepSpy.mockImplementation(async () => {
      publishPairedNodeTools(
        "late-node",
        [{ pluginId: "web_search", name: "session_status", command: "late.status" }],
        { registered: true },
      );
      return true;
    });

    const exact = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["web_search"],
      },
    });
    expect(toolNames(exact)).toEqual(["web_search"]);
    expect(heavyFactory).not.toHaveBeenCalled();
  });

  it("keeps collision-suffixed paired-node warning declarations bounded under narrowed caps", async () => {
    const logWarnSpy = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
    const { cfg, workspaceDir, heavyFactory } = setupFixture({
      cfg: { tools: { allow: ["session_status", "n_lookup_2", "n_lookup_3"] } },
      extraEntries: [
        createNamedToolEntry("local-lookup", "lookup", {
          declaredNames: ["lookup"],
          factory: vi.fn(() => makeTool("lookup")),
        }),
        createNamedToolEntry("local-prefixed-lookup", "n_lookup", {
          declaredNames: ["n_lookup"],
          factory: vi.fn(() => makeTool("n_lookup")),
        }),
      ],
    });
    publishPairedNodeTools("n", [{ pluginId: "node-n", name: "lookup", command: "n.lookup" }], {
      registered: true,
    });

    const exact = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["session_status"],
      },
    });
    expect(toolNames(exact)).toEqual(["session_status"]);
    expect(heavyFactory).not.toHaveBeenCalled();
    const warnings = logWarnSpy.mock.calls.map(([message]) => message).join("\n");
    expect(warnings).toContain("n_lookup_3");
    expect(warnings).not.toContain("n_lookup_2");
  });

  it("preserves cross-tool availability schemas and descriptions when narrowing core tools", async () => {
    {
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: {
          agents: { entries: { main: {} } },
          tools: { swarm: true },
        },
      });
      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      const uncappedSpawn = uncapped.tools.find((tool) => tool.name === "sessions_spawn");
      expect(uncappedSpawn).toBeDefined();
      expect(uncappedSpawn?.parameters).toHaveProperty("properties.collect");
      expect(uncappedSpawn?.parameters).toHaveProperty("properties.outputSchema");
      expect(uncappedSpawn?.parameters).toHaveProperty("properties.groupId");
      expect(uncappedSpawn?.description).toContain("await with agents_wait.");

      heavyFactory.mockClear();
      const exactSpawn = await resolveMcpLoopbackScopedTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["sessions_spawn"],
        },
      });
      expect(toolNames(exactSpawn)).toEqual(["sessions_spawn"]);
      expect(heavyFactory).not.toHaveBeenCalled();
      expect(exactSpawn.tools[0]?.parameters).toEqual(uncappedSpawn?.parameters);
      expect(exactSpawn.tools[0]?.description).toBe(uncappedSpawn?.description);

      heavyFactory.mockClear();
      const policySpawn = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["sessions_spawn"],
        },
      });
      expect(toolNames(policySpawn)).toEqual(["sessions_spawn"]);
      expect(heavyFactory).not.toHaveBeenCalled();
      expect(policySpawn.tools[0]?.parameters).toEqual(uncappedSpawn?.parameters);
      expect(policySpawn.tools[0]?.description).toBe(uncappedSpawn?.description);

      heavyFactory.mockClear();
      const uncappedSearch = uncapped.tools.find((tool) => tool.name === "sessions_search");
      const exactSearch = await resolveMcpLoopbackScopedTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["sessions_search"],
        },
      });
      expect(toolNames(exactSearch)).toEqual(["sessions_search"]);
      expect(heavyFactory).not.toHaveBeenCalled();
      expect(exactSearch.tools[0]?.description).toBe(uncappedSearch?.description);
      expect(exactSearch.tools[0]?.description).toContain("sessions_history");
    }

    {
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: {
          agents: { entries: { main: {} } },
          tools: { swarm: true, deny: ["agents_wait"] },
        },
      });
      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      const uncappedSpawn = uncapped.tools.find((tool) => tool.name === "sessions_spawn");
      expect(uncappedSpawn?.parameters).not.toHaveProperty("properties.collect");

      heavyFactory.mockClear();
      const exactSpawn = await resolveMcpLoopbackScopedTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["sessions_spawn"],
        },
      });
      expect(toolNames(exactSpawn)).toEqual(["sessions_spawn"]);
      expect(heavyFactory).not.toHaveBeenCalled();
      expect(exactSpawn.tools[0]?.parameters).toEqual(uncappedSpawn?.parameters);
      expect(exactSpawn.tools[0]?.description).toBe(uncappedSpawn?.description);
    }
  });

  it("skips unrelated plugin-id witnesses in exact mode when no configured policy references them", async () => {
    const unrelatedWitnessFactory = vi.fn(() => makeTool("clock_other"));
    const ownerFactory = vi.fn(() => makeTool("clock_lookup"));
    const { cfg, workspaceDir, heavyFactory } = setupFixture({
      extraEntries: [
        createNamedToolEntry("clock_lookup", "clock_other", {
          source: "/virtual/clock-witness.js",
          declaredNames: ["clock_other"],
          factory: unrelatedWitnessFactory,
        }),
        createNamedToolEntry("clock-owner", "clock_lookup", {
          source: "/virtual/clock-owner.js",
          declaredNames: ["clock_lookup"],
          factory: ownerFactory,
        }),
      ],
    });

    const exact = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["clock_lookup"],
      },
    });
    expect(toolNames(exact)).toEqual(["clock_lookup"]);
    expect(ownerFactory).toHaveBeenCalledTimes(1);
    expect(unrelatedWitnessFactory).not.toHaveBeenCalled();
    expect(heavyFactory).not.toHaveBeenCalled();

    unrelatedWitnessFactory.mockClear();
    ownerFactory.mockClear();
    heavyFactory.mockClear();
    const policyReferencedExact = await resolveMcpLoopbackScopedTools({
      cfg: { ...cfg, tools: { allow: ["clock_lookup"] } },
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["clock_lookup"],
      },
    });
    expect(toolNames(policyReferencedExact)).toEqual([]);
    expect(unrelatedWitnessFactory).toHaveBeenCalledTimes(1);
    expect(heavyFactory).not.toHaveBeenCalled();
  });

  it("propagates chained paired-node policy-group witness collisions under narrowed caps", async () => {
    {
      const localBFactory = vi.fn(() => makeTool("b"));
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: {
          tools: {
            allow: ["*"],
            byProvider: { openai: { allow: ["alpha-witness-plugin", "n1_b", "n2_n1_b"] } },
          },
        },
        extraEntries: [
          createNamedToolEntry("local-b", "b", {
            source: "/virtual/local-b.js",
            declaredNames: ["b"],
            factory: localBFactory,
          }),
        ],
      });
      publishPairedNodeTools(
        "n1",
        [{ pluginId: "alpha-witness-plugin", name: "b", command: "n1.b" }],
        {
          registered: true,
        },
      );
      publishPairedNodeTools(
        "n2",
        [{ pluginId: "zeta-target-plugin", name: "n1_b", command: "n2.n1_b" }],
        { registered: true },
      );

      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          modelProvider: "openai",
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      expect(toolNames(uncapped)).toEqual(["n1_b", "n2_n1_b"]);

      localBFactory.mockClear();
      heavyFactory.mockClear();
      const narrowed = await resolveMcpLoopbackScopedTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          modelProvider: "openai",
          senderIsOwner: true,
          toolsAllow: ["n2_n1_b"],
        },
      });
      expect(toolNames(narrowed)).toEqual(["n2_n1_b"]);
      expect(localBFactory).toHaveBeenCalledTimes(1);
      expect(heavyFactory).not.toHaveBeenCalled();
      removeConnectedNodePluginTools("n1");
      removeConnectedNodePluginTools("n2");
      publishedNodeIds.delete("n1");
      publishedNodeIds.delete("n2");
    }

    {
      const localBFactory = vi.fn(() => makeTool("b_local"));
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: {
          tools: {
            allow: ["*"],
            byProvider: { openai: { allow: ["a", "b"] } },
          },
        },
        extraEntries: [
          createNamedToolEntry("owner-a", "a", {
            source: "/virtual/owner-a.js",
            declaredNames: ["a"],
            factory: vi.fn(() => makeTool("a")),
          }),
          createNamedToolEntry("b", "b_local", {
            source: "/virtual/local-b-group.js",
            declaredNames: ["b_local"],
            factory: localBFactory,
          }),
        ],
      });
      publishPairedNodeTools("n1", [{ pluginId: "a", name: "b", command: "n1.b" }], {
        registered: true,
      });
      publishPairedNodeTools("n2", [{ pluginId: "b", name: "c", command: "n2.c" }], {
        registered: true,
      });

      const { entries, nameCounts } = collectConnectedNodePluginTools();
      const plan = computeNodeCollisionWatchPlan({
        entries,
        nameCounts,
        allowlist: createPluginToolAllowlist(),
        denylist: [],
        constructionCap: createPluginToolConstructionCap({
          mode: "exact",
          allowlist: ["a"],
          policyGroupWitnessPluginIds: ["a", "b"],
        }),
        extraActiveToolNames: new Set(["a"]),
      });
      expect(plan.activeNodeToolNames.has("b")).toBe(true);
      expect(plan.activeNodeToolNames.has("c")).toBe(true);

      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          modelProvider: "openai",
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      expect(toolNames(uncapped)).toEqual(["b_local", "b", "c"]);

      localBFactory.mockClear();
      heavyFactory.mockClear();
      const narrowed = await resolveMcpLoopbackScopedTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          modelProvider: "openai",
          senderIsOwner: true,
          toolsAllow: ["a"],
        },
      });
      expect(toolNames(narrowed)).toEqual([]);
      expect(localBFactory).toHaveBeenCalledTimes(1);
      expect(heavyFactory).not.toHaveBeenCalled();
    }
  });

  it("handles policy-mode bundled collisions with prefixed node aliases and warns on unused prefixes", async () => {
    {
      const bundledShadowed = {
        ...makeTool("n_lookup"),
        label: "n_lookup",
        execute: async () => ({
          content: [{ type: "text" as const, text: "ok" }],
          details: undefined,
        }),
      };
      setPluginToolMeta(bundledShadowed, { pluginId: "bundle-mcp", optional: false });
      const { cfg, workspaceDir } = setupFixture({
        cfg: {
          tools: {
            allow: ["*"],
            byProvider: { openai: { allow: ["bundle-mcp"] } },
          },
        },
        extraEntries: [
          createNamedToolEntry("other-owner", "bundle-mcp", {
            source: "/virtual/other-owner.js",
            declaredNames: ["bundle-mcp"],
            factory: vi.fn(() => makeTool("bundle-mcp")),
          }),
          createNamedToolEntry("local-lookup", "lookup", {
            source: "/virtual/local-lookup.js",
            declaredNames: ["lookup"],
            factory: vi.fn(() => makeTool("lookup")),
          }),
        ],
      });
      publishPairedNodeTools("n", [{ pluginId: "node-n", name: "lookup", command: "n.lookup" }], {
        registered: true,
      });

      const uncapped = await resolveMcpLoopbackPolicyTools({
        cfg,
        bundledTools: [bundledShadowed],
        context: {
          sessionKey: SESSION,
          workspaceDir,
          modelProvider: "openai",
          senderIsOwner: true,
          toolsAllow: ["*"],
        },
      });
      expect(toolNames(uncapped)).toEqual(["bundle-mcp"]);

      const policy = await resolveMcpLoopbackPolicyTools({
        cfg,
        bundledTools: [bundledShadowed],
        context: {
          sessionKey: SESSION,
          workspaceDir,
          modelProvider: "openai",
          senderIsOwner: true,
          toolsAllow: ["bundle-mcp"],
        },
      });
      expect(toolNames(policy)).toEqual(["bundle-mcp"]);
    }

    {
      const logWarnSpy = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
      const { cfg, workspaceDir, heavyFactory } = setupFixture({
        cfg: { tools: { allow: ["session_status", "n_solo_tool"] } },
      });
      publishPairedNodeTools(
        "n",
        [{ pluginId: "node-n", name: "solo_tool", command: "n.solo_tool" }],
        { registered: true },
      );

      const exact = await resolveMcpLoopbackScopedTools({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["session_status"],
        },
      });
      expect(toolNames(exact)).toEqual(["session_status"]);
      expect(heavyFactory).not.toHaveBeenCalled();
      const warnings = logWarnSpy.mock.calls.map(([message]) => message).join("\n");
      expect(warnings).toContain("n_solo_tool");
    }
  });

  it("preserves the nodes exec companion hint under a nodes-only exact cap when nodeExecAvailable is true", async () => {
    const { cfg, workspaceDir, heavyFactory } = setupFixture({
      cfg: { tools: { exec: { host: "node" } } },
    });
    const uncapped = await resolveGatewayScopedTools({
      cfg,
      surface: "loopback",
      sessionKey: SESSION,
      workspaceDir,
      senderIsOwner: true,
      includeNodeExecTool: true,
      nodeExecAllowed: true,
      nodeExecAvailable: () => true,
    });
    const uncappedNodes = uncapped.tools.find((tool) => tool.name === "nodes");
    expect(uncappedNodes?.description).toContain("use the exec tool with host=node to list files");

    heavyFactory.mockClear();
    const narrowed = await resolveGatewayScopedTools({
      cfg,
      surface: "loopback",
      sessionKey: SESSION,
      workspaceDir,
      senderIsOwner: true,
      includeNodeExecTool: true,
      nodeExecAllowed: true,
      nodeExecAvailable: () => true,
      toolsAllow: ["nodes"],
      toolsAllowMode: "exact",
    });
    const narrowedNodes = narrowed.tools.find((tool) => tool.name === "nodes");
    expect(narrowedNodes?.description).toBe(uncappedNodes?.description);
    expect(narrowedNodes?.description).toContain("use the exec tool with host=node to list files");
    expect(heavyFactory).not.toHaveBeenCalled();
  });

  it("skips unselected core tool factories before construction while preserving selected, alias, companion, and collision-witness factories", async () => {
    const computerSpy = vi.spyOn(computerTool, "createComputerTool");
    const cronSpy = vi.spyOn(cronTool, "createCronTool");
    const dashboardSpy = vi.spyOn(dashboardTool, "createDashboardTool");
    const presenceSpy = vi.spyOn(presenceTool, "createPresenceTool");
    const gatewaySpy = vi.spyOn(gatewayTool, "createGatewayTool");
    const sessionsSendSpy = vi.spyOn(sessionsSendTool, "createSessionsSendTool");
    const sessionsSpawnSpy = vi.spyOn(sessionsSpawnTool, "createSessionsSpawnTool");
    const agentsListSpy = vi.spyOn(agentsListTool, "createAgentsListTool");
    const ttsSpy = vi.spyOn(ttsTool, "createTtsTool");
    const sessionStatusSpy = vi.spyOn(sessionStatusTool, "createSessionStatusTool");
    const clearCoreSpies = () => {
      computerSpy.mockClear();
      cronSpy.mockClear();
      dashboardSpy.mockClear();
      presenceSpy.mockClear();
      gatewaySpy.mockClear();
      sessionsSendSpy.mockClear();
      sessionsSpawnSpy.mockClear();
      agentsListSpy.mockClear();
      ttsSpy.mockClear();
      sessionStatusSpy.mockClear();
    };

    const { cfg, workspaceDir, heavyFactory } = setupFixture();
    for (const resolve of [resolveMcpLoopbackScopedTools, resolveMcpLoopbackPolicyTools]) {
      clearCoreSpies();
      const resolved = await resolve({
        cfg,
        context: {
          sessionKey: SESSION,
          workspaceDir,
          senderIsOwner: true,
          toolsAllow: ["session_status"],
        },
      });
      expect(toolNames(resolved)).toEqual(["session_status"]);
      expect(sessionStatusSpy).toHaveBeenCalledTimes(1);
      expect(computerSpy).not.toHaveBeenCalled();
      expect(cronSpy).not.toHaveBeenCalled();
      expect(dashboardSpy).not.toHaveBeenCalled();
      expect(presenceSpy).not.toHaveBeenCalled();
      expect(gatewaySpy).not.toHaveBeenCalled();
      expect(sessionsSendSpy).not.toHaveBeenCalled();
      expect(sessionsSpawnSpy).not.toHaveBeenCalled();
      expect(agentsListSpy).not.toHaveBeenCalled();
      expect(ttsSpy).not.toHaveBeenCalled();
      expect(heavyFactory).not.toHaveBeenCalled();
    }

    clearCoreSpies();
    const cronAliasResolved = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["cron"],
      },
    });
    expect(toolNames(cronAliasResolved)).toEqual(["automations"]);
    expect(cronSpy).toHaveBeenCalledTimes(1);
    expect(computerSpy).not.toHaveBeenCalled();
    expect(dashboardSpy).not.toHaveBeenCalled();
    expect(presenceSpy).not.toHaveBeenCalled();
    expect(sessionsSpawnSpy).not.toHaveBeenCalled();

    clearCoreSpies();
    const companionResolved = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["agents_list"],
      },
    });
    expect(toolNames(companionResolved)).toEqual(["agents_list"]);
    expect(agentsListSpy).toHaveBeenCalledTimes(1);
    expect(sessionsSpawnSpy).toHaveBeenCalledTimes(1);
    expect(computerSpy).not.toHaveBeenCalled();
    expect(cronSpy).not.toHaveBeenCalled();
    expect(dashboardSpy).not.toHaveBeenCalled();
    expect(ttsSpy).not.toHaveBeenCalled();

    const collidingTtsFactory = vi.fn(() => makeTool("tts"));
    const witnessFixture = setupFixture({
      extraEntries: [
        createNamedToolEntry("tts-shadow-plugin", "tts", {
          source: path.join(workspaceDir, "tts-shadow.js"),
          declaredNames: ["tts"],
          factory: collidingTtsFactory,
        }),
      ],
    });
    clearCoreSpies();
    const witnessResolved = await resolveMcpLoopbackPolicyTools({
      cfg: witnessFixture.cfg,
      context: {
        sessionKey: SESSION,
        workspaceDir: witnessFixture.workspaceDir,
        senderIsOwner: true,
        toolsAllow: ["tts-shadow-plugin"],
      },
    });
    expect(toolNames(witnessResolved)).toEqual([]);
    expect(ttsSpy).toHaveBeenCalledTimes(1);
    expect(computerSpy).not.toHaveBeenCalled();
    expect(cronSpy).not.toHaveBeenCalled();
    expect(dashboardSpy).not.toHaveBeenCalled();
    expect(presenceSpy).not.toHaveBeenCalled();
  });
});
