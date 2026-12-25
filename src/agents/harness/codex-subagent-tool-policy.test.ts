import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createPluginMetadataSnapshot,
  makeRegistry,
} from "../../config/plugin-auto-enable.test-helpers.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { setCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata.test-support.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import { SCHEDULED_HOSTED_APPS_DENY } from "../inherited-tool-deny.js";
import { isToolAllowedByPolicies } from "../tool-policy-match.js";
import { preparePluginHarnessToolPolicies } from "./execution-environment.js";

const codex = await loadBundledPluginFacade<{
  CODEX_NATIVE_TOOL_REQUIREMENTS: readonly string[];
  CODEX_TOOL_POLICY_SAFE_DENY_NAMES: readonly string[];
  buildCodexRuntimeThreadConfigForRun: (
    params: {
      modelId: string;
      pluginHarnessToolPolicyRestricted: boolean;
      pluginHarnessToolPolicySafeDeniedTools?: readonly string[];
    },
    config: Record<string, unknown> | undefined,
    options: {
      nativeCodeModeEnabled: boolean;
      hostSystemAgentActive: boolean;
      webSearchAllowed?: boolean;
    },
  ) => Record<string, unknown>;
}>({ pluginId: "codex", artifactBasename: "test-api.js" });
const tempDirs = useSessionStoreTempDirs(afterAll, "codex-child-policy-");
const prepare = (
  params: Omit<Parameters<typeof preparePluginHarnessToolPolicies>[0], "provider" | "modelId">,
  safeDenyToolNames: readonly string[] = codex.CODEX_TOOL_POLICY_SAFE_DENY_NAMES,
) =>
  preparePluginHarnessToolPolicies(
    { agentId: "main", provider: "openai", modelId: "test-model", ...params },
    safeDenyToolNames,
    codex.CODEX_NATIVE_TOOL_REQUIREMENTS,
  );
const threadConfig = (
  policy: {
    toolPolicyRestricted: boolean;
    safeDeniedToolNames?: readonly string[];
  },
  config: Record<string, unknown> = { "features.apps": true },
  options: { webSearchAllowed?: boolean } = {},
) =>
  codex.buildCodexRuntimeThreadConfigForRun(
    {
      modelId: "test-model",
      pluginHarnessToolPolicyRestricted: policy.toolPolicyRestricted,
      pluginHarnessToolPolicySafeDeniedTools: policy.safeDeniedToolNames,
    },
    config,
    { nativeCodeModeEnabled: true, hostSystemAgentActive: false, ...options },
  );

describe("Codex subagent native tool policy", () => {
  it.each([
    { name: "exact intent denial", tools: { deny: ["intent"] }, restricted: false },
    { name: "agent intent denial", tools: { deny: [" INTENT "] }, agent: true, restricted: false },
    {
      name: "LanceDB denial",
      tools: { deny: ["memory_store"] },
      plugin: "memory-lancedb",
      tool: "memory_store",
      restricted: false,
    },
    {
      name: "wiki denial",
      tools: { deny: ["wiki_search"] },
      plugin: "memory-wiki",
      tool: "wiki_search",
      restricted: false,
    },
    {
      name: "unrelated audited plugin denial",
      tools: { deny: ["fixture_lookup"] },
      plugin: "fixture",
      tool: "fixture_lookup",
      audit: true,
      restricted: false,
    },
    {
      name: "unaudited plugin denial",
      tools: { deny: ["fixture_lookup"] },
      plugin: "fixture",
      tool: "fixture_lookup",
      restricted: true,
    },
    { name: "mixed unsafe denial", tools: { deny: ["intent", "browser"] }, restricted: true },
    { name: "wildcard denial", tools: { deny: ["intent*"] }, restricted: true },
    { name: "finite allowlist", tools: { allow: ["message"], deny: ["intent"] }, restricted: true },
    {
      name: "missing plugin declaration",
      tools: { deny: ["intent"] },
      declared: false,
      restricted: true,
    },
  ])(
    "preserves hosted apps only for an audited $name",
    async ({ tools, restricted, declared, plugin, tool, audit, agent }) => {
      const toolName = tool ?? "intent";
      const config: OpenClawConfig = agent
        ? { agents: { entries: { main: { tools } } } }
        : { tools };
      const workspaceDir = process.cwd();
      const manifestRegistry = makeRegistry(
        declared === false
          ? []
          : [
              {
                id: plugin ?? "memory-core",
                origin: "bundled",
                channels: [],
                contracts: { tools: [toolName] },
              },
            ],
      );
      setCurrentPluginMetadataSnapshot(
        createPluginMetadataSnapshot({ config, manifestRegistry, workspaceDir }),
        { config, workspaceDir },
      );
      try {
        const policy = await prepare(
          {
            config,
            workspaceDir,
            sessionKey: "agent:main:main",
            sessionId: "intent-policy",
          },
          [...codex.CODEX_TOOL_POLICY_SAFE_DENY_NAMES, ...(audit ? [toolName] : [])],
        );
        expect(isToolAllowedByPolicies(toolName, policy.runtimePolicies)).toBe(false);
        expect(policy.toolPolicyRestricted).toBe(restricted);
        expect(threadConfig(policy)["features.apps"]).toBe(!restricted);
        if (!restricted) {
          expect(policy.safeDeniedToolNames).toEqual([toolName]);
        }
      } finally {
        setCurrentPluginMetadataSnapshot(undefined);
      }
    },
  );

  it("preserves native tools for OpenClaw admin/status-only denial", async () => {
    const deny = ["agents_list", "openclaw", "session_status", "progress_card"];
    const policy = await prepare({
      sessionKey: "agent:main:main",
      sessionId: "policy-root",
      config: { tools: { deny } },
    });
    for (const tool of deny) {
      expect(isToolAllowedByPolicies(tool, policy.runtimePolicies), tool).toBe(false);
    }
    expect(policy.toolPolicyRestricted).toBe(false);
    const config = threadConfig(policy);
    expect(config["features.code_mode"]).toBe(true);
    expect(config).not.toHaveProperty(["agents.enabled"]);
  });

  it("preserves native tools when denying audited OpenClaw-only, device, goal, plugin, and session tools", async () => {
    const deny = [
      "agents_wait",
      "code_execution",
      "create_goal",
      "dismiss_task",
      "get_goal",
      "github_identity_status",
      "github_publish",
      "mobile_ui",
      "nodes",
      "plugins",
      "portal",
      "presence",
      "screen",
      "secrets",
      "sessions",
      "sessions_yield",
      "suggest_task",
      "terminal",
      "theme",
      "update_goal",
    ];
    const policy = await prepare({
      sessionKey: "agent:main:main",
      sessionId: "policy-audited-core",
      config: { agents: { entries: { main: { tools: { profile: "coding", deny } } } } },
    });
    expect(policy.toolPolicyRestricted).toBe(false);
    expect(policy.safeDeniedToolNames).toEqual(deny.toSorted());
    for (const tool of deny) {
      expect(isToolAllowedByPolicies(tool, policy.runtimePolicies), tool).toBe(false);
    }
    for (const tool of codex.CODEX_NATIVE_TOOL_REQUIREMENTS) {
      expect(isToolAllowedByPolicies(tool, policy.runtimePolicies), tool).toBe(true);
    }
    const config = threadConfig(policy);
    expect(config["features.code_mode"]).toBe(true);
    expect(config["features.shell_tool"]).toBe(true);
    expect(config["features.unified_exec"]).not.toBe(false);
    expect(config["features.view_image"]).not.toBe(false);
    expect(config["features.apps"]).toBe(true);
    expect(config["features.goals"]).toBe(false);
    expect(config["features.tool_suggest"]).toBe(false);
    expect(config["features.recommended_plugins"]).toBe(false);
    expect(config).not.toHaveProperty(["agents.enabled"]);
  });

  it("enforces web_search and ask_user denies natively without disabling native coding tools", async () => {
    const deny = ["ask_user", "web_search"];
    const policy = await prepare({
      sessionKey: "agent:main:main",
      sessionId: "policy-search-and-ask",
      config: { agents: { entries: { main: { tools: { profile: "coding", deny } } } } },
    });
    expect(policy.toolPolicyRestricted).toBe(false);
    expect(policy.safeDeniedToolNames).toEqual(deny);
    for (const tool of deny) {
      expect(isToolAllowedByPolicies(tool, policy.runtimePolicies), tool).toBe(false);
    }
    const config = threadConfig(
      policy,
      {
        "features.apps": true,
        "features.default_mode_request_user_input": true,
        "tools.experimental_request_user_input.enabled": true,
        "features.standalone_web_search": true,
        "features.web_search_cached": true,
        "features.web_search_request": true,
        web_search: "live",
      },
      { webSearchAllowed: true },
    );
    expect(config).toMatchObject({
      "features.code_mode": true,
      "features.shell_tool": true,
      "features.default_mode_request_user_input": false,
      "tools.experimental_request_user_input.enabled": false,
      "features.standalone_web_search": false,
      "features.web_search_cached": false,
      "features.web_search_request": false,
      web_search: "disabled",
    });
    expect(config["features.unified_exec"]).not.toBe(false);
    expect(config["features.view_image"]).not.toBe(false);
  });

  it.each(["browser", "view_image", "exec", "sessions_*"])(
    "restricts the whole native surface for unaudited or indivisible denial %s",
    async (deniedTool) => {
      const policy = await prepare({
        sessionKey: "agent:main:main",
        sessionId: `policy-unaudited-${deniedTool}`,
        config: { tools: { deny: [deniedTool] } },
      });
      expect(policy.toolPolicyRestricted).toBe(true);
      const config = threadConfig(policy);
      expect(config["features.code_mode"]).toBe(false);
      expect(config["features.shell_tool"]).toBe(false);
      expect(config["features.unified_exec"]).toBe(false);
      expect(config["features.view_image"]).toBe(false);
    },
  );

  it.each([
    { name: "hidden child", key: "subagent", config: {} },
    { name: "unstamped dashboard child", key: "dashboard", config: {} },
    {
      name: "leaf at the depth cap",
      key: "subagent",
      config: { agents: { defaults: { subagents: { maxSpawnDepth: 1 } } } },
    },
  ] satisfies Array<{
    name: string;
    key?: string;
    config: OpenClawConfig;
  }>)("preserves the effective policy for $name", async (testCase) => {
    const sessionKey = `agent:main:${testCase.key ?? "subagent"}:policy-child`;
    const store = path.join(tempDirs.make(), "sessions.json");
    await replaceSessionEntry(
      { sessionKey, storePath: store },
      {
        sessionId: "policy-child",
        updatedAt: 1,
        spawnDepth: 1,
        spawnedBy: "agent:main:main",
      },
    );
    const policy = await prepare({
      sessionKey,
      sessionId: "policy-child",
      config: { ...testCase.config, session: { store } },
    });
    for (const tool of ["gateway", "openclaw", "sessions_send", "conversations_turn"]) {
      expect(isToolAllowedByPolicies(tool, policy.runtimePolicies), tool).toBe(false);
    }
    expect(policy.toolPolicyRestricted).toBe(false);
    const config = threadConfig(policy);
    expect(config["features.code_mode"]).toBe(true);
    for (const key of ["agents.enabled", "features.multi_agent", "features.multi_agent_v2"]) {
      expect(config).not.toHaveProperty([key]);
    }
  });

  it("disables only hosted apps for a child of scheduled work", async () => {
    const sessionKey = "agent:main:dashboard:scheduled-child";
    const store = path.join(tempDirs.make(), "sessions.json");
    await replaceSessionEntry(
      { sessionKey, storePath: store },
      {
        sessionId: "scheduled-child",
        updatedAt: 1,
        createdVia: "spawn",
        spawnDepth: 1,
        spawnedBy: "agent:main:main",
        inheritedToolPolicyVersion: 1,
        inheritedToolDeny: [SCHEDULED_HOSTED_APPS_DENY],
      },
    );
    const context = { sessionKey, sessionId: "scheduled-child", config: { session: { store } } };
    const policy = await prepare(context);
    expect(policy.toolPolicyRestricted).toBe(false);
    expect(policy.safeDeniedToolNames).toContain(SCHEDULED_HOSTED_APPS_DENY);
    expect(threadConfig(policy)).toMatchObject({
      "features.apps": false,
      "features.code_mode": true,
      apps: { _default: { enabled: false } },
    });
    const otherHarness = await prepare(context, []);
    expect(otherHarness.toolPolicyRestricted).toBe(false);
    expect(otherHarness.safeDeniedToolNames).toEqual([]);
  });

  it.each([
    { name: "an unrestricted parent", inheritedToolDeny: undefined, restricted: false },
    { name: "a restricted parent", inheritedToolDeny: ["exec"], restricted: true },
  ])("keeps native tools for a visible spawn from $name", async (testCase) => {
    const sessionKey = "agent:main:dashboard:visible-child";
    const store = path.join(tempDirs.make(), "sessions.json");
    await replaceSessionEntry(
      { sessionKey, storePath: store },
      {
        sessionId: "visible-child",
        updatedAt: 1,
        createdVia: "spawn",
        spawnDepth: 1,
        spawnedBy: "agent:main:main",
        inheritedToolPolicyVersion: 1,
        inheritedToolDeny: testCase.inheritedToolDeny,
      },
    );
    const policy = await prepare({
      sessionKey,
      sessionId: "visible-child",
      config: { agents: { defaults: { subagents: { maxSpawnDepth: 1 } } }, session: { store } },
    });
    for (const tool of ["gateway", "sessions_send", "conversations_turn", "sessions_spawn"]) {
      expect(isToolAllowedByPolicies(tool, policy.runtimePolicies), tool).toBe(true);
    }
    expect(isToolAllowedByPolicies("exec", policy.runtimePolicies)).toBe(!testCase.restricted);
    expect(policy.toolPolicyRestricted).toBe(testCase.restricted);
    expect(threadConfig(policy)["features.code_mode"]).toBe(!testCase.restricted);
  });
});
