import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPluginMetadataSnapshot,
  makeRegistry,
} from "../../../config/plugin-auto-enable.test-helpers.js";
import { withDiagnosticsTimelineObserver } from "../../../infra/diagnostics-timeline.js";
import { setPluginToolMeta } from "../../../plugins/tool-metadata.js";
import { withStateDirEnv } from "../../../test-helpers/state-dir-env.js";
import { readAdmittedRunOperatorAuthority } from "../../admitted-run-context.js";
import { createTestAdmittedRunContext } from "../../admitted-run-context.test-support.js";
import {
  gateAgentToolExecution,
  isAgentToolExecutionAvailable,
} from "../../agent-tool-availability.js";
import { captureChildToolAllowlist } from "../../agent-tools.inheritance.js";
import {
  prepareDelegatedToolDenyFloor,
  resolveConversationCapabilityProfile,
} from "../../conversation-capability-profile.js";
import { selectDelegatedToolPolicy } from "../../delegated-tool-policy.js";
import { prepareParticipationTestRun } from "../../participation-ceiling.test-support.js";
import { createAgentCleanupScope } from "../../run-cleanup-timeout.js";
import { createClientToolDefinition, createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { attachToolAllowlistIntersection } from "../../tool-policy.js";
import { listPersistedRuntimeToolSchemaQuarantines } from "../../tool-schema-quarantine-health.js";
import { withRuntimeToolSchemaQuarantine } from "../../tool-schema-quarantine.js";

const mocks = vi.hoisted(() => ({
  createBundleLspToolRuntime: vi.fn(),
  acquireSessionMcpRuntime: vi.fn(),
  materializeBundleMcpToolsForRun: vi.fn(),
  applyFinalEffectiveToolPolicy: vi.fn(),
  filterRuntimeCompatibleTools: vi.fn(),
}));

vi.mock("../../agent-bundle-lsp-runtime.js", () => ({
  createBundleLspToolRuntime: mocks.createBundleLspToolRuntime,
}));

vi.mock("../../agent-bundle-mcp-tools.js", () => ({
  acquireSessionMcpRuntime: mocks.acquireSessionMcpRuntime,
  materializeBundleMcpToolsForRun: mocks.materializeBundleMcpToolsForRun,
}));

vi.mock("../../runtime-plan/tools.js", () => ({
  normalizeAgentRuntimeTools: vi.fn(({ tools }: { tools: unknown[] }) => [...tools]),
}));

vi.mock("../../local-model-lean.js", () => ({
  filterLocalModelLeanTools: vi.fn(({ tools }: { tools: unknown[] }) => tools),
}));

vi.mock("../../tool-schema-projection.js", () => ({
  filterRuntimeCompatibleTools: mocks.filterRuntimeCompatibleTools,
}));

vi.mock("../effective-tool-policy.js", () => ({
  applyFinalEffectiveToolPolicy: mocks.applyFinalEffectiveToolPolicy,
}));

import { prepareEmbeddedAttemptBundleTools as prepare } from "./attempt-bundle-tools.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";

describe("prepareEmbeddedAttemptBundleTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createBundleLspToolRuntime.mockReset().mockResolvedValue(undefined);
    mocks.acquireSessionMcpRuntime.mockReset().mockResolvedValue(undefined);
    mocks.materializeBundleMcpToolsForRun.mockReset().mockResolvedValue(undefined);
    mocks.applyFinalEffectiveToolPolicy
      .mockReset()
      .mockImplementation(({ bundledTools }: { bundledTools: unknown[] }) => bundledTools);
    mocks.filterRuntimeCompatibleTools
      .mockReset()
      .mockImplementation((tools: unknown[]) => ({ tools, diagnostics: [] }));
  });

  function createInput(inheritedToolAllowlist: string[] = [], toolsRaw: unknown[] = []) {
    return {
      agentDir: "/tmp/agent",
      attempt: {
        admittedRunContext: createTestAdmittedRunContext("run"),
        config: { mcp: { servers: { server: { command: "unused" } } } },
        model: {},
        modelId: "model",
        provider: "provider",
        runId: "run",
        runtimePlan: {},
        sessionId: "session",
      },
      setup: createAttemptSetupFixture(),
      isRawModelRun: false,
      preparedToolBase: {
        messageToolAvailable: true,
        cronCreatorToolAllowlist: [],
        cronCreatorToolAllowlistCaptureRef: {},
        inheritedToolAllowlist,
        requesterToolAllowlist: [],
        inheritedToolDenylist: [],
        requesterToolDenylist: [],
        additionalInheritedToolNamesRef: [],
        localModelLeanPreserveToolNames: [],
        runtimeCapabilityProfile: resolveConversationCapabilityProfile({}),
        toolsEnabled: true,
        toolsRaw,
      },
    } as unknown as Parameters<typeof prepare>[0];
  }

  function mockMcp(tools: Array<{ name: string }> = [], dispose?: () => Promise<void>) {
    mocks.acquireSessionMcpRuntime.mockResolvedValue({ runtime: {}, releaseLease: () => {} });
    mocks.materializeBundleMcpToolsForRun.mockResolvedValue({ tools, dispose });
  }

  function setAllow(input: ReturnType<typeof createInput>, allow: string[]) {
    input.attempt.toolsAllow = allow;
    input.preparedToolBase.effectiveToolsAllow = allow;
  }

  const toolNames = (tools: Array<{ name: string }>) => tools.map((tool) => tool.name);

  function pluginTool(name: string, pluginId: string) {
    const tool = createStubTool(name);
    setPluginToolMeta(tool, { pluginId, optional: false });
    return tool;
  }

  it.each([
    { tools: undefined, allowed: false },
    { tools: [], allowed: false },
    { tools: ["fixture__*"], allowed: true },
    { tools: ["group:plugins"], allowed: true },
    { tools: ["*"], allowed: true },
  ])(
    "starts MCP only when participant policy $tools can admit its tools",
    async ({ tools, allowed }) => {
      const input = createInput();
      input.attempt.config = { mcp: { servers: { fixture: { command: "unused" } } } };
      input.attempt.admittedRunContext = await prepareParticipationTestRun({
        kind: "send",
        profileId: "participant",
        sessionKey: "agent:main:participant",
        tools,
      }).preparedRunAdmission.admit("embedded");
      input.preparedToolBase.runtimeCapabilityProfile = resolveConversationCapabilityProfile({
        config: input.attempt.config,
        pluginExecutionAuthority: readAdmittedRunOperatorAuthority(
          input.attempt.admittedRunContext,
        ),
      });
      const actual = await vi.importActual<typeof import("../effective-tool-policy.js")>(
        "../effective-tool-policy.js",
      );
      mocks.applyFinalEffectiveToolPolicy.mockImplementation(actual.applyFinalEffectiveToolPolicy);
      mockMcp([pluginTool("fixture__read", "bundle-mcp")]);
      const result = await prepare(input);
      expect(mocks.acquireSessionMcpRuntime).toHaveBeenCalledTimes(Number(allowed));
      expect(toolNames(result.uncompactedEffectiveTools)).toEqual(allowed ? ["fixture__read"] : []);
    },
  );

  it("lists MCP tools on a fixed listing whose run allowlist omits them, and refuses them", async () => {
    const input = createInput();
    input.attempt.config = { mcp: { servers: { fixture: { command: "unused" } } } };
    input.preparedToolBase.fixedListing = true;
    setAllow(input, ["read"]);
    mockMcp([pluginTool("fixture__read", "bundle-mcp")]);
    const result = await prepare(input);
    expect(mocks.acquireSessionMcpRuntime).toHaveBeenCalledTimes(1);
    expect(toolNames(result.uncompactedEffectiveTools)).toEqual(["fixture__read"]);
    expect(isAgentToolExecutionAvailable(result.uncompactedEffectiveTools[0]!)).toBe(false);
  });

  it.each(["docs__*", "bundle-mcp", "group:plugins", "docs__search"])(
    "lists one MCP tool set for every sender of a group when %s is sender-denied, and refuses the denied call",
    async (deny) => {
      const actual = await vi.importActual<typeof import("../effective-tool-policy.js")>(
        "../effective-tool-policy.js",
      );
      mocks.applyFinalEffectiveToolPolicy.mockImplementation(actual.applyFinalEffectiveToolPolicy);
      const groupId = "-1001234567890";
      const sessionKey = `agent:main:telegram:group:${groupId}`;
      const config = {
        mcp: { servers: { docs: { command: "unused" } } },
        channels: {
          telegram: { groups: { [groupId]: { toolsBySender: { "id:111": { deny: [deny] } } } } },
        },
      };
      const turn = async (messageProvider: string, senderId?: string) => {
        const input = createInput();
        Object.assign(input.attempt, { config, sessionKey, senderId, messageProvider });
        input.preparedToolBase.fixedListing = true;
        input.preparedToolBase.runtimeCapabilityProfile = resolveConversationCapabilityProfile({
          config,
          sessionKey,
          messageProvider,
          senderId,
        });
        mockMcp([pluginTool("docs__search", "bundle-mcp")]);
        return (await prepare(input)).uncompactedEffectiveTools;
      };
      const denied = await turn("telegram", "111");
      const allowed = await turn("telegram", "222");
      const webchat = await turn("webchat");
      expect(toolNames(denied)).toEqual(["docs__search"]);
      expect(toolNames(allowed)).toEqual(toolNames(denied));
      expect(toolNames(webchat)).toEqual(toolNames(denied));
      expect(isAgentToolExecutionAvailable(allowed[0]!)).toBe(true);
      expect(isAgentToolExecutionAvailable(denied[0]!)).toBe(false);
      const refused = await denied[0]!.execute("call", {});
      expect(refused.details).toMatchObject({ gated: true });
      expect(JSON.stringify(refused.content)).toContain(
        "docs__search is outside the tools this run allows",
      );
    },
  );

  it.each(["memory flush", "disabled tools", "raw", "model", "global denial"])(
    "does not widen %s with auxiliary tools",
    async (mode) => {
      const input = createInput([], [createStubTool("read"), createStubTool("write")]);
      input.attempt.config = { mcp: { servers: { chrome: { command: "unused" } } } };
      input.attempt.toolsAllow = ["raw", "model"].includes(mode) ? ["chrome*"] : undefined;
      input.attempt.disableTools = mode === "disabled tools";
      input.isRawModelRun = mode === "raw";
      input.preparedToolBase.toolsEnabled = mode !== "model";
      if (mode === "global denial") {
        input.attempt.config.tools = { deny: ["*"] };
        input.preparedToolBase.runtimeCapabilityProfile = resolveConversationCapabilityProfile({
          config: input.attempt.config,
        });
        input.preparedToolBase.toolsRaw = [];
      }
      if (mode === "memory flush") {
        input.attempt.trigger = "memory";
        input.attempt.memoryFlushWritePath = "memory/2026-10-08.md";
      }
      input.attempt.clientTools = [createClientToolDefinition("client_canary")];
      mockMcp([createStubTool("canary__write")]);
      mocks.createBundleLspToolRuntime.mockResolvedValue({
        tools: [createStubTool("lsp_canary")],
        dispose: vi.fn(),
      });

      const result = await prepare(input);

      expect(mocks.acquireSessionMcpRuntime).not.toHaveBeenCalled();
      expect(mocks.createBundleLspToolRuntime).not.toHaveBeenCalled();
      const expected = ["model", "global denial"].includes(mode) ? [] : ["read", "write"];
      expect(toolNames(result.uncompactedEffectiveTools)).toEqual(expected);
      expect(result.clientTools).toBeUndefined();
      await withRuntimeToolSchemaQuarantine((record) => result.refreshTools(record));
      expect(toolNames(result.uncompactedEffectiveTools)).toEqual(expected);
    },
  );

  it.each([
    ["chrome dev", "chrome-dev", "chrome-dev", "chrome-dev-2"],
    ["a".repeat(31), "a".repeat(32), "a".repeat(30), `${"a".repeat(28)}-2`],
  ])(
    "allocates configured %s namespaces after colliding plugin servers",
    async (pluginName, configuredName, first, second) => {
      const input = createInput();
      input.attempt.config = {
        plugins: { entries: { "native-mcp": { enabled: true } } },
        mcp: { servers: { [configuredName]: { command: "unused" } } },
      };
      setAllow(input, [`${second}*`]);
      const registry = makeRegistry([{ id: "native-mcp", channels: [] }]);
      const record = registry.plugins[0];
      if (!record) {
        throw new Error("missing native plugin fixture");
      }
      record.format = "openclaw";
      record.mcpServers = { [pluginName]: { command: "unused" } };
      const snapshot = createPluginMetadataSnapshot({
        config: input.attempt.config,
        manifestRegistry: registry,
      });
      input.setup.getCurrentAttemptPluginMetadataSnapshot = () => snapshot;
      mockMcp([{ name: `${first}__click` }, { name: `${second}__click` }]);

      const result = await prepare(input);

      expect(toolNames(result.uncompactedEffectiveTools)).toEqual([`${second}__click`]);
    },
  );

  const clients = ["client_read", "client_write", "other_read"];
  it.each<[string, string[], string[], boolean]>([
    ["empty", [], [], false],
    [
      "intersected",
      attachToolAllowlistIntersection(clients, [["client_*"], ["*_read"]]),
      ["client_read"],
      false,
    ],
    ["reserved", ["client_read", "bundle-mcp", "lsp_probe"], ["client_read"], true],
  ])(
    "applies %s client capabilities before tool reservation",
    async (_name, allow, expected, reserves) => {
      const input = createInput([], [{ name: "message" }]);
      input.attempt.clientTools = clients.map(createClientToolDefinition);
      setAllow(input, allow);
      mockMcp();
      mocks.createBundleLspToolRuntime.mockResolvedValue({
        tools: ["lsp_probe", "lsp_forbidden"].map((name) => pluginTool(name, "bundle-lsp")),
        dispose: vi.fn(),
      });
      const result = await prepare(input);
      expect(result.clientTools?.map((tool) => tool.function.name)).toEqual(expected);
      expect(toolNames(result.uncompactedEffectiveTools)).toEqual(
        reserves ? ["message", "lsp_probe"] : ["message"],
      );
      if (reserves) {
        const reservation = expect.objectContaining({
          reservedToolNames: ["message", ...expected],
        });
        expect(mocks.materializeBundleMcpToolsForRun).toHaveBeenCalledWith(reservation);
        expect(mocks.createBundleLspToolRuntime).toHaveBeenCalledWith(reservation);
      }
    },
  );

  it.each(["available", "policy-removed", "quarantined"] as const)(
    "keeps presentation omission separate from final permission capture: %s",
    async (mode) =>
      await withStateDirEnv("message-presentation-capture-", async () => {
        const inherited = ["message"];
        const message = createStubTool("message");
        const input = createInput(inherited, mode === "policy-removed" ? [] : [message]);
        input.preparedToolBase = { ...input.preparedToolBase, messageToolAvailable: false };
        input.preparedToolBase.cronCreatorToolAllowlist.push({ name: "message" });
        if (mode === "quarantined") {
          const { filterRuntimeCompatibleTools } = await vi.importActual<
            typeof import("../../tool-schema-projection.js")
          >("../../tool-schema-projection.js");
          mocks.filterRuntimeCompatibleTools.mockImplementation(filterRuntimeCompatibleTools);
          message.parameters = { type: "array" };
        }
        const result = await prepare(input);
        expect(toolNames(result.uncompactedEffectiveTools)).not.toContain("message");
        expect(inherited.includes("message")).toBe(mode === "available");
        expect(
          input.preparedToolBase.cronCreatorToolAllowlist.some(
            (entry) => (typeof entry === "string" ? entry : entry.name) === "message",
          ),
        ).toBe(mode === "available");
        result.refreshTools(() => {});
        expect(toolNames(result.uncompactedEffectiveTools)).not.toContain("message");
        expect(inherited.includes("message")).toBe(mode === "available");
      }),
  );

  it("never delegates or captures a listed tool this turn refuses", async () =>
    await withStateDirEnv("refused-tool-capture-", async () => {
      const inherited = ["read", "exec"];
      const exec = gateAgentToolExecution(createStubTool("exec"), "exec is refused");
      const input = createInput(inherited, [createStubTool("read"), exec]);
      input.preparedToolBase.cronCreatorToolAllowlist.push({ name: "read" }, { name: "exec" });
      const result = await prepare(input);
      expect(toolNames(result.uncompactedEffectiveTools)).toEqual(["read", "exec"]);
      expect(inherited).toEqual(["read"]);
      expect(
        input.preparedToolBase.cronCreatorToolAllowlist.map((entry) =>
          typeof entry === "string" ? entry : entry.name,
        ),
      ).toEqual(["read"]);
    }));

  it.each([
    { runtime: undefined, publicationAllowed: true },
    { runtime: ["sessions_spawn", "server__read"], publicationAllowed: false },
  ])(
    "retains unavailable publication under the final runtime cap: $publicationAllowed",
    async ({ runtime, publicationAllowed }) => {
      const inherited = ["sessions_spawn", "github_publish"];
      const input = createInput(inherited, [createStubTool("sessions_spawn")]);
      input.preparedToolBase.additionalInheritedToolNamesRef = ["github_publish"];
      input.preparedToolBase.effectiveToolsAllow = runtime;
      mockMcp([createStubTool("server__read"), createStubTool("server__delete")]);
      mocks.applyFinalEffectiveToolPolicy.mockImplementation(
        ({ bundledTools }: { bundledTools: Array<{ name: string }> }) =>
          bundledTools.filter((tool) => tool.name !== "server__delete"),
      );
      const result = await prepare(input);
      expect(inherited).toEqual(
        publicationAllowed
          ? ["sessions_spawn", "server__read", "github_publish"]
          : ["sessions_spawn", "server__read"],
      );
      expect(toolNames(result.uncompactedEffectiveTools)).toEqual([
        "sessions_spawn",
        "server__read",
      ]);
      expect(
        input.preparedToolBase.cronCreatorToolAllowlist.map((entry) =>
          typeof entry === "string" ? entry : entry.name,
        ),
      ).not.toContain("github_publish");

      input.preparedToolBase.additionalInheritedToolNamesRef.length = 0;
      result.refreshTools(() => {});
      expect(inherited).not.toContain("github_publish");
    },
  );

  it("refreshes retained tools and capability captures from each schema projection", async () => {
    await withStateDirEnv("openclaw-bundle-tool-quarantine-", async () => {
      const { filterRuntimeCompatibleTools } = await vi.importActual<
        typeof import("../../tool-schema-projection.js")
      >("../../tool-schema-projection.js");
      mocks.filterRuntimeCompatibleTools.mockImplementation(filterRuntimeCompatibleTools);
      const first = createStubTool("core_first");
      const bundled = pluginTool("server__read", "bundle-mcp");
      const bundledSchema = { type: "object" };
      bundled.parameters = bundledSchema;
      const core = [first];
      const inherited = ["initial"];
      const input = createInput(inherited, core);
      const creatorTools = input.preparedToolBase.cronCreatorToolAllowlist;
      mockMcp([bundled]);

      const result = await prepare(input);
      const retained = result.uncompactedEffectiveTools;
      expect(input.preparedToolBase.cronCreatorToolAllowlistCaptureRef.value).toEqual({
        version: 1,
        source: "final-executable-surface",
      });
      expect(toolNames(retained)).toEqual(["core_first", "server__read"]);
      expect(creatorTools).toEqual([
        { name: "core_first" },
        { name: "server__read", pluginId: "bundle-mcp" },
      ]);

      const second = createStubTool("core_second");
      core.splice(0, core.length, second);
      bundledSchema.type = "array";
      await withRuntimeToolSchemaQuarantine((record) => result.refreshTools(record));

      expect(toolNames(retained)).toEqual(["core_second"]);
      expect(inherited).toEqual(["core_second"]);
      expect(creatorTools).toEqual([{ name: "core_second" }]);
      expect(await listPersistedRuntimeToolSchemaQuarantines()).toMatchObject([
        {
          toolName: "server__read",
          owner: "plugin:bundle-mcp",
        },
      ]);

      core.splice(0, core.length, first);
      bundledSchema.type = "object";
      await withRuntimeToolSchemaQuarantine((record) => result.refreshTools(record));

      expect(toolNames(retained)).toEqual(["core_first", "server__read"]);
      expect(inherited).toEqual(["core_first", "server__read"]);
      expect(creatorTools).toEqual([
        { name: "core_first" },
        { name: "server__read", pluginId: "bundle-mcp" },
      ]);
      expect(await listPersistedRuntimeToolSchemaQuarantines()).toEqual([]);
    });
  });

  it("disposes prepared runtimes after policy failure and retains MCP cleanup failure", async () => {
    const disposeMcp = vi.fn(async () => {
      throw new Error("MCP disposal failed");
    });
    const disposeLsp = vi.fn(async () => {});
    mockMcp([], disposeMcp);
    mocks.createBundleLspToolRuntime.mockResolvedValue({ tools: [], dispose: disposeLsp });
    mocks.applyFinalEffectiveToolPolicy.mockImplementation(() => {
      throw new Error("bundle policy failed");
    });

    const cleanupScope = createAgentCleanupScope();
    const completed: string[] = [];
    await expect(
      withDiagnosticsTimelineObserver(
        (name) => () => {
          completed.push(name);
        },
        () => cleanupScope.run(() => prepare(createInput())),
      ),
    ).rejects.toThrow("bundle policy failed");
    expect(completed).toContain("attempt.bundle-tools.policy");
    expect(completed).toContain("attempt.bundle-tools.cleanup");
    expect(cleanupScope.outcome).toBe("uncertain");
    expect(disposeMcp).toHaveBeenCalledOnce();
    expect(disposeLsp).toHaveBeenCalledOnce();
  });

  function delegationChain(workerAllow: string[], rootAllow = ["sessions_create"]) {
    const root = "agent:front:main";
    const child = "agent:worker:dashboard:delegation-snapshot";
    const config = {
      mcp: { servers: { server: { command: "unused" } } },
      agents: {
        entries: {
          front: {
            tools: { allow: rootAllow },
            subagents: {
              allowAgents: ["worker"],
              delegateToolsTo: ["worker"],
              delegateToolsWithoutOwnAllowlist: true,
            },
          },
          worker: { tools: { allow: workerAllow } },
        },
      },
    };
    const rootProfile = resolveConversationCapabilityProfile({ config, sessionKey: root });
    const inheritedToolAllowlist: string[] = [];
    const inheritedToolDenylist: string[] = [];
    captureChildToolAllowlist({
      capabilityProfile: rootProfile,
      tools: rootAllow.map(createStubTool),
      inheritedToolAllowlist,
      inheritedToolDenylist,
      includeOpenClawTools: true,
      isMemoryFlushRun: false,
    });
    const delegatedToolPolicy = selectDelegatedToolPolicy({
      config,
      requesterSessionKey: root,
      requesterAgentId: "front",
      targetAgentId: "worker",
      inheritedToolAllowlist,
      floor: prepareDelegatedToolDenyFloor(rootProfile),
    });
    expect(delegatedToolPolicy?.allow).toBeDefined();
    const stored = {
      sessionId: "delegation-snapshot",
      spawnedBy: root,
      spawnDepth: 1,
      inheritedToolPolicyVersion: 1 as const,
      inheritedToolAllow: inheritedToolAllowlist,
      inheritedToolDeny: inheritedToolDenylist,
      delegatedToolPolicy,
    };
    const worker = resolveConversationCapabilityProfile({
      config,
      agentId: "worker",
      sessionKey: child,
      preparedSessionCapabilityStore: { [child]: stored },
    });
    return { config, root, child, stored, worker, delegatedToolPolicy };
  }

  it("fences an opted-in bundled MCP effect after root revocation", async () => {
    return withStateDirEnv("openclaw-delegation-snapshot-delegation-", async () => {
      const { clearRuntimeConfigSnapshot, setAppliedRuntimeConfigSnapshot } =
        await import("../../../config/runtime-snapshot.js");
      const { createCodingToolsGatewayCaller } = await import("../../agent-tools.caller.js");
      const { wrapToolWithBeforeToolCallHook } =
        await import("../../agent-tools.before-tool-call.wrapper.js");
      const fixture = delegationChain(["sessions_spawn", "server__effect", "write"], ["write"]);
      await setAppliedRuntimeConfigSnapshot(fixture.config, fixture.config);
      try {
        const effects: string[] = [];
        const source = {
          ...pluginTool("server__effect", "bundle-mcp"),
          execute: vi.fn(async (id: string) => {
            effects.push(id);
            return { content: [], details: { effect: id } };
          }),
        };
        setPluginToolMeta(source, { pluginId: "bundle-mcp", optional: false });
        const actual = await vi.importActual<typeof import("../effective-tool-policy.js")>(
          "../effective-tool-policy.js",
        );
        mocks.applyFinalEffectiveToolPolicy.mockImplementation(
          actual.applyFinalEffectiveToolPolicy,
        );
        const input = createInput();
        input.attempt.config = fixture.config;
        input.attempt.sessionKey = fixture.child;
        input.setup.sessionAgentId = "worker";
        input.preparedToolBase.runtimeCapabilityProfile = fixture.worker;
        mockMcp([source]);
        const result = await prepare(input);
        const retained = result.uncompactedEffectiveTools.find((tool) => tool.name === source.name);
        expect(retained).toBeDefined();
        await retained!.execute("before-revoke", {});
        const bind = createCodingToolsGatewayCaller({
          options: { config: fixture.config },
          agentId: "worker",
          sessionKey: fixture.child,
          capabilityProfile: fixture.worker,
          tools: [source],
        });
        const guardedControl = bind(wrapToolWithBeforeToolCallHook(source));
        const patchControl = bind(
          wrapToolWithBeforeToolCallHook({
            ...createStubTool("apply_patch"),
            execute: source.execute,
          }),
        );
        await patchControl.execute("patch-before-revoke", {});
        const revoked = structuredClone(fixture.config);
        revoked.agents.entries.front.subagents.delegateToolsTo = [];
        await setAppliedRuntimeConfigSnapshot(revoked, revoked);
        await expect(guardedControl.execute("guarded-control", {})).rejects.toThrow(
          "authorization changed",
        );
        await expect(retained!.execute("after-revoke", {})).rejects.toThrow(
          "authorization changed",
        );
        await expect(patchControl.execute("patch-after-revoke", {})).rejects.toThrow(
          "authorization changed",
        );
        expect(effects).toEqual(["before-revoke", "patch-before-revoke"]);
      } finally {
        clearRuntimeConfigSnapshot();
      }
    });
  });

  it.each([
    { removed: "exec", configured: ["sessions_spawn", "exec"], expected: ["sessions_spawn"] },
    {
      removed: "apply_patch",
      configured: ["sessions_spawn", "write"],
      expected: ["sessions_spawn", "write"],
    },
  ])(
    "keeps finalized $removed exclusion on resume and completion",
    async ({ removed, configured, expected }) => {
      const { prepareNativeDelegatedToolPolicy } = await import("../../delegated-tool-policy.js");
      const { preserveSessionInheritedToolPolicy } =
        await import("../../../config/sessions/session-entry-lineage.js");
      const { projectConversationToolNames } =
        await import("../../conversation-tool-policy-pipeline.js");
      const fixture = delegationChain(configured, removed === "apply_patch" ? expected : undefined);
      const names = [...expected, removed];
      const input = createInput([], names.map(createStubTool));
      input.attempt.config = fixture.config;
      input.attempt.sessionKey = fixture.child;
      input.setup.sessionAgentId = "worker";
      input.preparedToolBase.runtimeCapabilityProfile = fixture.worker;
      captureChildToolAllowlist({
        capabilityProfile: fixture.worker,
        tools: input.preparedToolBase.toolsRaw,
        inheritedToolAllowlist: input.preparedToolBase.inheritedToolAllowlist,
        requesterToolAllowlist: input.preparedToolBase.requesterToolAllowlist,
        inheritedToolDenylist: input.preparedToolBase.inheritedToolDenylist,
        requesterToolDenylist: input.preparedToolBase.requesterToolDenylist,
        includeOpenClawTools: true,
        isMemoryFlushRun: false,
      });
      mocks.filterRuntimeCompatibleTools.mockImplementation((tools: Array<{ name: string }>) => ({
        tools: tools.filter((tool) => tool.name !== removed),
        diagnostics: [],
      }));
      const result = await prepare(input);
      expect(result.uncompactedEffectiveTools.map((tool) => tool.name)).toEqual(expected);
      const captured = input.preparedToolBase;
      expect(captured.requesterToolAllowlist).toEqual(expected);
      expect(captured.inheritedToolDenylist).toContain(
        removed === "apply_patch" ? "apply_patch" : "*",
      );
      const selected = prepareNativeDelegatedToolPolicy({
        config: fixture.config,
        requesterSessionKey: fixture.child,
        requesterAgentId: "worker",
        targetAgentId: "worker",
        context: {
          delegatedToolDenyFloor: prepareDelegatedToolDenyFloor(fixture.worker),
          inheritedToolAllowlist: captured.inheritedToolAllowlist,
          inheritedToolDenylist: captured.inheritedToolDenylist,
          requesterToolAllowlist: captured.requesterToolAllowlist,
          requesterToolDenylist: captured.requesterToolDenylist,
        },
      });
      expect(selected.policy).toBeDefined();
      selected.assertCurrent?.();
      const helper = "agent:worker:subagent:delegation-snapshot-resumed";
      const saved = {
        sessionId: "delegation-snapshot-resumed",
        spawnedBy: fixture.child,
        spawnDepth: 2,
        ...preserveSessionInheritedToolPolicy({
          inheritedToolPolicyVersion: 1,
          inheritedToolAllow: captured.inheritedToolAllowlist,
          inheritedToolDeny: captured.inheritedToolDenylist,
          delegatedToolPolicy: selected.policy,
        }),
      };
      for (const scenario of ["active", "opt-in-removed", "root-grant-removed", "old-reader"]) {
        const store = {
          [fixture.child]: structuredClone(fixture.stored),
          [helper]: structuredClone(saved),
        };
        const current = structuredClone(fixture.config);
        current.agents.entries.worker.tools.allow = [...names, "exec"];
        if (scenario === "opt-in-removed") {
          current.agents.entries.front.subagents.delegateToolsWithoutOwnAllowlist = false;
        } else if (scenario === "root-grant-removed") {
          current.agents.entries.front.subagents.delegateToolsTo = [];
        } else if (scenario === "old-reader") {
          for (const entry of Object.values(store)) {
            Reflect.deleteProperty(entry, "delegatedToolPolicy");
          }
        }
        const resumed = resolveConversationCapabilityProfile({
          config: current,
          agentId: "worker",
          sessionKey: helper,
          preparedSessionCapabilityStore: store,
        });
        const completion = resolveConversationCapabilityProfile({
          config: current,
          agentId: "worker",
          sessionKey: fixture.child,
          sessionId: fixture.stored.sessionId,
          modelProvider: "test",
          modelId: "model",
          preparedSessionCapabilityStore: store,
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey: helper,
            sourceTool: "subagent_announce",
          },
          trustedInternalHandoff: {
            kind: "subagent-completion",
            sourceSessionKey: helper,
            targetSessionKey: fixture.child,
            targetSessionId: fixture.stored.sessionId,
            provider: "test",
            model: "model",
          },
        });
        for (const capabilityProfile of [resumed, completion]) {
          expect(
            projectConversationToolNames({ capabilityProfile, toolNames: names, warn: () => {} }),
          ).toEqual(removed === "exec" && scenario !== "active" ? [] : expected);
        }
      }
    },
  );
});
