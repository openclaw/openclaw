import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPluginMetadataSnapshot,
  makeRegistry,
} from "../../../config/plugin-auto-enable.test-helpers.js";
import * as nodeCatalog from "../../../gateway/node-catalog-read.js";
import { NodeRegistry } from "../../../gateway/node-registry.js";
import { createSessionMutationTestContext } from "../../../gateway/server-methods/sessions-mutations.owner.test-support.js";
import { withDiagnosticsTimelineObserver } from "../../../infra/diagnostics-timeline.js";
import { setPluginToolMeta } from "../../../plugins/tool-metadata.js";
import { withStateDirEnv } from "../../../test-helpers/state-dir-env.js";
import { readAdmittedRunOperatorAuthority } from "../../admitted-run-context.js";
import { createTestAdmittedRunContext } from "../../admitted-run-context.test-support.js";
import { buildBundleMcpToolsFromCatalog } from "../../agent-bundle-mcp-materialize.js";
import { buildRequesterConnectCatalog } from "../../agent-bundle-mcp-requester-connect.js";
import {
  gateAgentToolExecution,
  isAgentToolExecutionAvailable,
} from "../../agent-tool-availability.js";
import { captureChildToolAllowlist } from "../../agent-tools.inheritance.js";
import {
  prepareDelegatedToolDenyFloor,
  resolveConversationCapabilityProfile,
} from "../../conversation-capability-profile.js";
import { prepareNativeDelegatedToolPolicy } from "../../delegated-tool-policy.js";
import { prepareParticipationTestRun } from "../../participation-ceiling.test-support.js";
import { createAgentCleanupScope } from "../../run-cleanup-timeout.js";
import {
  createClientToolDefinition,
  createMcpStubTool,
  createStubTool,
} from "../../test-helpers/agent-tool-stubs.js";
import { delegatedWorker } from "../../test-helpers/delegated-worker.js";
import { createToolPolicyMatcher } from "../../tool-policy-match.js";
import { attachToolAllowlistIntersection } from "../../tool-policy.js";
import { listPersistedRuntimeToolSchemaQuarantines } from "../../tool-schema-quarantine-health.js";
import { withRuntimeToolSchemaQuarantine } from "../../tool-schema-quarantine.js";
import { withGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";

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
        childToolPolicyCapture: {},
        additionalInheritedToolNamesRef: [],
        sessionEventToolNamesRef: [],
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

  it("projects plugin node offers from known routes without narrowing inherited tools", async () => {
    const transfer = createStubTool("fixture_transfer");
    setPluginToolMeta(transfer, {
      pluginId: "fixture",
      optional: false,
      nodeToolOffer: { commands: ["fixture.fetch"], platform: "macos" },
    });
    const inherited = ["nodes", transfer.name];
    const input = createInput(inherited, [createStubTool("nodes"), transfer]);
    const context = createSessionMutationTestContext(input.attempt.config ?? {});
    context.nodeRegistry = new NodeRegistry();
    using catalog = vi.spyOn(nodeCatalog, "readKnownNodeCatalog");
    const render = (bound = true) =>
      withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: "agent:main:plugin-node-offers",
          ...(bound ? { gatewayContextResolver: () => context } : {}),
        },
        () => prepare(input),
      );
    catalog.mockResolvedValue({ nodes: [], connectedNodes: [] });
    const absent = await render();
    expect(toolNames(absent.uncompactedEffectiveTools)).toEqual(["nodes"]);
    expect(absent.absentPluginNodeOffers?.get(transfer.name)).toBe(true);
    expect(inherited).toContain(transfer.name);
    expect(input.preparedToolBase.cronCreatorToolAllowlist).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: transfer.name })]),
    );

    const node = { nodeId: "fixture-node", commands: ["fixture.fetch"], connected: false };
    for (const [candidate, offered] of [
      [{ ...node, platform: "linux" }, false],
      [{ ...node, platform: "macOS 15" }, true],
      [node, true],
    ] as const) {
      catalog.mockResolvedValue({ nodes: [candidate], connectedNodes: [] });
      expect(toolNames((await render()).uncompactedEffectiveTools).includes(transfer.name)).toBe(
        offered,
      );
    }
    catalog.mockRejectedValue(new Error("inventory unavailable"));
    expect(toolNames((await render()).uncompactedEffectiveTools)).toContain(transfer.name);
    catalog.mockClear();
    expect(toolNames((await render(false)).uncompactedEffectiveTools)).toContain(transfer.name);
    input.attempt.sessionForkRequest = {
      ownOutputLimit: false,
      cachedReply: true,
      pin: { prefix: "Pinned", tools: [transfer] },
    };
    expect(toolNames((await render()).uncompactedEffectiveTools)).toContain(transfer.name);
    expect(catalog).not.toHaveBeenCalled();
  });

  it("omits an absent local mobile UI route without narrowing inherited tools", async () => {
    const inherited = ["mobile_ui", "nodes"];
    const input = createInput(inherited, ["nodes", "mobile_ui"].map(createStubTool));
    const context = createSessionMutationTestContext(input.attempt.config ?? {});
    context.nodeRegistry = new NodeRegistry();
    using catalog = vi.spyOn(nodeCatalog, "readKnownNodeCatalog");
    const render = (bound = true) =>
      withGatewayToolCallerIdentity(
        {
          agentId: "main",
          sessionKey: "agent:main:mobile-catalog",
          ...(bound ? { gatewayContextResolver: () => context } : {}),
        },
        () => prepare(input),
      );
    const list = async (bound = true) => toolNames((await render(bound)).uncompactedEffectiveTools);
    const android = {
      nodeId: "synthetic-android",
      platform: "android",
      caps: ["mobileUI"],
      commands: ["mobile.ui.observe", "mobile.ui.act"],
      connected: false,
    };
    input.attempt.config = {
      gateway: { mode: "local", remote: { url: "wss://remote.example.test" } },
    };
    catalog.mockResolvedValue({ nodes: [], connectedNodes: [] });
    expect(await list()).toEqual(["nodes"]);
    expect(inherited).toEqual(expect.arrayContaining(["mobile_ui", "nodes"]));
    expect(input.preparedToolBase.cronCreatorToolAllowlist).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "mobile_ui" })]),
    );

    const mobileUi = createStubTool("mobile_ui");
    input.preparedToolBase.toolsRaw.splice(1, 1, gateAgentToolExecution(mobileUi, "Not allowed"));
    const held = await render();
    expect(toolNames(held.uncompactedEffectiveTools)).toEqual(["nodes"]);
    expect(held.absentMobileUiRoute?.otherwiseCallable).toBe(false);
    input.preparedToolBase.toolsRaw.splice(1, 1, mobileUi);

    catalog.mockClear();
    input.attempt.sessionForkRequest = {
      ownOutputLimit: false,
      cachedReply: true,
      pin: { prefix: "Pinned", tools: [mobileUi] },
    };
    const replay = await render();
    expect(toolNames(replay.uncompactedEffectiveTools)).toEqual(["nodes", "mobile_ui"]);
    expect(replay.absentMobileUiRoute).toBeUndefined();
    expect(catalog).not.toHaveBeenCalled();
    input.attempt.sessionForkRequest = undefined;

    catalog.mockResolvedValue({
      nodes: [{ ...android, commands: ["mobile.ui.observe"], connected: true }],
      connectedNodes: [],
    });
    expect(await list()).toEqual(["nodes"]);

    catalog.mockResolvedValue({ nodes: [android], connectedNodes: [] });
    expect(await list()).toEqual(["nodes", "mobile_ui"]);

    catalog.mockRejectedValue(new Error("catalog unavailable"));
    expect(await list()).toEqual(["nodes", "mobile_ui"]);

    catalog.mockClear();
    input.attempt.config = {
      gateway: { mode: "remote", remote: { url: "wss://remote.example.test" } },
    };
    expect(await list(false)).toEqual(["nodes", "mobile_ui"]);
    expect(catalog).not.toHaveBeenCalled();

    catalog.mockResolvedValue({ nodes: [], connectedNodes: [] });
    expect(await list()).toEqual(["nodes"]);

    catalog.mockClear();
    input.attempt.config = {};
    input.preparedToolBase.toolsRaw.splice(1, 1, pluginTool("mobile_ui", "fixture"));
    catalog.mockResolvedValue({ nodes: [], connectedNodes: [] });
    expect(await list()).toEqual(["nodes", "mobile_ui"]);
    expect(catalog).not.toHaveBeenCalled();
  });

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

  it("lists the session's MCP tools to a participant and refuses calls outside its ceiling", async () => {
    const input = createInput();
    input.attempt.config = { mcp: { servers: { fixture: { command: "unused" } } } };
    input.preparedToolBase.fixedListing = true;
    input.attempt.admittedRunContext = await prepareParticipationTestRun({
      kind: "send",
      profileId: "participant",
      sessionKey: "agent:main:participant",
    }).preparedRunAdmission.admit("embedded");
    input.preparedToolBase.runtimeCapabilityProfile = resolveConversationCapabilityProfile({
      config: input.attempt.config,
      pluginExecutionAuthority: readAdmittedRunOperatorAuthority(input.attempt.admittedRunContext),
    });
    const actual = await vi.importActual<typeof import("../effective-tool-policy.js")>(
      "../effective-tool-policy.js",
    );
    mocks.applyFinalEffectiveToolPolicy.mockImplementation(actual.applyFinalEffectiveToolPolicy);
    const read = pluginTool("fixture__read", "bundle-mcp");
    const execute = vi.spyOn(read, "execute");
    mockMcp([read]);
    const result = await prepare(input);
    expect(mocks.acquireSessionMcpRuntime).toHaveBeenCalledTimes(1);
    expect(toolNames(result.uncompactedEffectiveTools)).toEqual(["fixture__read"]);
    const listed = result.uncompactedEffectiveTools[0]!;
    expect(isAgentToolExecutionAvailable(listed)).toBe(false);
    expect((await listed.execute("participant", {})).details).toMatchObject({
      gated: true,
      participation: { status: "requestable", tool: "fixture__read" },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    { participant: true, startsLsp: false },
    { participant: false, startsLsp: true },
  ])(
    "starts language servers on a fixed listing only when the turn can call them (participant=$participant)",
    async ({ participant, startsLsp }) => {
      const input = createInput();
      input.attempt.config = { mcp: { servers: { fixture: { command: "unused" } } } };
      input.preparedToolBase.fixedListing = true;
      if (participant) {
        input.attempt.admittedRunContext = await prepareParticipationTestRun({
          kind: "send",
          profileId: "participant",
          sessionKey: "agent:main:participant",
          tools: ["read"],
        }).preparedRunAdmission.admit("embedded");
      }
      mockMcp([pluginTool("fixture__read", "bundle-mcp")]);
      await prepare(input);
      expect(mocks.acquireSessionMcpRuntime).toHaveBeenCalledTimes(1);
      expect(mocks.createBundleLspToolRuntime).toHaveBeenCalledTimes(Number(startsLsp));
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
    ["telegram", true],
    ["webchat", false],
    [undefined, false],
  ] as const)("routes MCP questions of a %s run to its chat: %s", async (channel, delivered) => {
    const input = createInput();
    input.attempt.messageChannel = channel;
    const { onBlockReply, onPartialReply, onToolResult } = Object.assign(input.attempt, {
      onBlockReply: vi.fn(),
      onPartialReply: vi.fn(),
      onToolResult: vi.fn(),
    });
    mockMcp();

    await prepare(input);

    const [materialized] = mocks.materializeBundleMcpToolsForRun.mock.calls[0] ?? [];
    expect(materialized?.questionDelivery).toEqual(
      delivered ? { onBlockReply, onPartialReply, onToolResult } : undefined,
    );
  });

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

  it.each([
    ["an unrestricted turn", undefined, [], undefined, ["server__read", "server__connect"]],
    ["a turn limited to one tool", ["server__read"], [], undefined, ["server__read"]],
    [
      "a taken name",
      undefined,
      ["server__connect"],
      undefined,
      ["server__read", "server__connect-2"],
    ],
    ["a plugin's limit to other tools", undefined, [], ["exec"], []],
    ["a plugin's limit to sign-in", undefined, [], ["server__connect"], ["server__connect"]],
  ])("keeps sign-in for the next turn within %s", async (_case, allow, core, hook, expected) => {
    const input = createInput([], core.map(createStubTool));
    if (allow) {
      setAllow(input, allow);
    }
    mockMcp([createMcpStubTool("server", "read")]);
    mocks.acquireSessionMcpRuntime.mockResolvedValue({
      runtime: {
        requesterConnect: {
          authorizedServerNames: ["server"],
          catalog: buildRequesterConnectCatalog(["server"], new Map([["server", "server"]])),
        },
      },
      releaseLease: () => {},
    });
    const result = await prepare(input);
    const names = input.preparedToolBase.sessionEventToolNamesRef;
    expect(names).toEqual([]);
    result.settleSessionEventTools(result.uncompactedEffectiveTools);
    result.settleSessionEventTools(
      result.uncompactedEffectiveTools.filter((tool) => !hook || hook.includes(tool.name)),
      hook,
    );
    expect(names).toEqual(expected);
    result.settleSessionEventTools(
      result.uncompactedEffectiveTools.map((tool) => gateAgentToolExecution(tool, "Not allowed")),
      hook,
    );
    expect(names).not.toContain("server__read");
  });

  it.each([
    ["no limit", undefined, [], ["exec", "message", "write", "notes", "web_search"]],
    ["a limit", ["exec"], ["exec"], ["exec", "web_search"]],
    [
      "a limit with a forced reply tool",
      ["exec"],
      ["exec", "message"],
      ["exec", "message", "web_search"],
    ],
    ["a limit to a plugin", ["notebook"], ["notes"], ["notes", "web_search"]],
  ])("keeps built-in tools for the next turn within %s", async (_case, hook, live, expected) => {
    const core = [
      ...["exec", "message", "write"].map((name) => createStubTool(name)),
      pluginTool("notes", "notebook"),
    ];
    const input = createInput([], core);
    const names = input.preparedToolBase.sessionEventToolNamesRef as string[];
    names.push("exec", "message", "write", "notes", "web_search");
    const result = await prepare(input);
    for (let call = 0; call < 2; call += 1) {
      result.settleSessionEventTools(
        result.uncompactedEffectiveTools.filter((tool) => !hook || live.includes(tool.name)),
        hook,
      );
      expect(names).toEqual(expected);
    }
    result.settleSessionEventTools(result.uncompactedEffectiveTools);
    expect(names).toEqual(["exec", "message", "write", "notes", "web_search"]);
  });

  it("limits a web search function tool like any other tool for the next turn", async () => {
    const input = createInput([], [createStubTool("exec"), createStubTool("web_search")]);
    const names = input.preparedToolBase.sessionEventToolNamesRef as string[];
    names.push("exec", "web_search");
    const result = await prepare(input);
    result.settleSessionEventTools(
      result.uncompactedEffectiveTools.filter((tool) => tool.name === "exec"),
      ["exec"],
    );
    expect(names).toEqual(["exec"]);
  });

  it("keeps language server tools for the next turn within its limit", async () => {
    mocks.createBundleLspToolRuntime.mockResolvedValue({
      tools: [createStubTool("lsp_hover")],
      sessions: [],
      dispose: async () => {},
    });
    const input = createInput([], [createStubTool("exec")]);
    const names = input.preparedToolBase.sessionEventToolNamesRef as string[];
    names.push("exec");
    const result = await prepare(input);
    result.settleSessionEventTools(result.uncompactedEffectiveTools);
    expect(names).toEqual(["exec", "lsp_hover"]);
    result.settleSessionEventTools(
      result.uncompactedEffectiveTools.filter((tool) => tool.name === "exec"),
      ["exec"],
    );
    expect(names).toEqual(["exec"]);
  });

  it("uses the tools rebuilt after a permission change for the next turn", async () => {
    const core = [createStubTool("exec"), createStubTool("read")];
    const input = createInput([], core);
    const names = input.preparedToolBase.sessionEventToolNamesRef as string[];
    names.push("exec", "read");
    mockMcp([createMcpStubTool("server", "read")]);
    const result = await prepare(input);
    result.settleSessionEventTools(result.uncompactedEffectiveTools);
    core.push(createStubTool("write"));
    names.splice(0, names.length, "exec", "read", "write");
    result.refreshTools(() => {});
    result.settleSessionEventTools(result.uncompactedEffectiveTools);
    expect(names).toEqual(["exec", "read", "write", "server__read"]);
    result.settleSessionEventTools([], ["exec", "write"]);
    expect(names).toEqual(["exec", "write"]);
  });

  it.each([
    ["a shared server", ["team__crm"]],
    ["another connected personal server", ["team", "team__crm"]],
  ])("names sign-in like the next turn when %s has that name", async (_case, personal) => {
    const team = buildRequesterConnectCatalog(["team"], new Map([["team", "team"]]));
    const live = { ...team, tools: [{ ...team.tools[0]!, toolName: "crm__connect" }] };
    const signIn = buildRequesterConnectCatalog(
      personal,
      new Map(personal.map((server) => [server, server])),
    );
    const next = buildBundleMcpToolsFromCatalog({
      catalog: {
        ...live,
        servers: { ...signIn.servers, ...live.servers },
        tools: [
          ...live.tools,
          ...signIn.tools.filter(({ serverName }) => serverName === "team__crm"),
        ],
      },
    });
    const input = createInput([], []);
    mockMcp(buildBundleMcpToolsFromCatalog({ catalog: live }));
    mocks.acquireSessionMcpRuntime.mockResolvedValue({
      runtime: { requesterConnect: { authorizedServerNames: personal, catalog: signIn } },
      releaseLease: () => {},
    });
    const result = await prepare(input);
    result.settleSessionEventTools(result.uncompactedEffectiveTools);
    expect(toolNames(next)).toEqual(["team__crm__connect", "team__crm__connect-2"]);
    expect(input.preparedToolBase.sessionEventToolNamesRef).toEqual(
      expect.arrayContaining(toolNames(next)),
    );
  });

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

  function delegatedWorkerInput(
    workerAllow: string[] | undefined,
    tools: ReturnType<typeof createStubTool>[] = [],
  ) {
    const input = createInput([], tools);
    const worker = delegatedWorker(["sessions_spawn", "write"], workerAllow);
    const config = { ...input.attempt.config, ...worker.config };
    input.attempt.config = config;
    input.attempt.sessionKey = worker.sessionKey;
    input.setup.sessionAgentId = worker.agentId;
    input.preparedToolBase.runtimeCapabilityProfile = resolveConversationCapabilityProfile({
      ...worker,
      config,
    });
    return { config, input };
  }

  it("fences a delegated bundled MCP effect after root revocation", async () => {
    return withStateDirEnv("openclaw-delegation-snapshot-delegation-", async () => {
      const { clearRuntimeConfigSnapshot, setAppliedRuntimeConfigSnapshot } =
        await import("../../../config/runtime-snapshot.js");
      const { config, input } = delegatedWorkerInput(["sessions_spawn", "server__effect", "write"]);
      await setAppliedRuntimeConfigSnapshot(config, config);
      try {
        const source = pluginTool("server__effect", "bundle-mcp");
        const execute = vi.spyOn(source, "execute").mockResolvedValue({ content: [], details: {} });
        const actual = await vi.importActual<typeof import("../effective-tool-policy.js")>(
          "../effective-tool-policy.js",
        );
        mocks.applyFinalEffectiveToolPolicy.mockImplementation(
          actual.applyFinalEffectiveToolPolicy,
        );
        mockMcp([source]);
        const result = await prepare(input);
        const retained = result.uncompactedEffectiveTools.find((tool) => tool.name === source.name);
        await retained!.execute("before-revoke", {});
        const revoked = structuredClone(config);
        revoked.agents.entries.front.subagents.delegateToolsTo = [];
        await setAppliedRuntimeConfigSnapshot(revoked, revoked);
        await expect(retained!.execute("after-revoke", {})).rejects.toThrow(
          "authorization changed",
        );
        expect(execute.mock.calls.map(([id]) => id)).toEqual(["before-revoke"]);
      } finally {
        clearRuntimeConfigSnapshot();
      }
    });
  });

  it.each([
    {
      workerAllow: ["sessions_spawn", "write", "read"],
      expectedFallback: ["sessions_spawn", "write"],
    },
    { workerAllow: ["read"], expectedFallback: [] },
    { workerAllow: undefined, expectedFallback: ["sessions_spawn", "write"] },
  ])(
    "captures the final worker tools and their ordinary fallback: $workerAllow",
    async ({ workerAllow, expectedFallback }) => {
      const ordinary = ["sessions_spawn", "write"];
      const active = workerAllow ?? [...ordinary, "read"];
      const names = [...active, "apply_patch"];
      const { config, input } = delegatedWorkerInput(workerAllow, names.map(createStubTool));
      const profile = input.preparedToolBase.runtimeCapabilityProfile;
      const floor = prepareDelegatedToolDenyFloor(profile);
      const allow: string[] = [];
      const deny: string[] = [];
      input.preparedToolBase.childToolPolicyCapture.refresh = captureChildToolAllowlist({
        capabilityProfile: profile,
        tools: input.preparedToolBase.toolsRaw,
        delegatedToolDenyFloor: floor,
        inheritedToolAllowlist: allow,
        inheritedToolDenylist: deny,
        includeOpenClawTools: true,
        isMemoryFlushRun: false,
      });
      expect(floor?.requesterAllow).toContain("apply_patch");
      mocks.filterRuntimeCompatibleTools.mockImplementation((tools: Array<{ name: string }>) => ({
        tools: tools.filter((tool) => tool.name !== "apply_patch"),
        diagnostics: [],
      }));
      await prepare(input);
      expect(floor?.requesterAllow).toEqual(active);
      const handoff = prepareNativeDelegatedToolPolicy({
        config,
        requesterAgentId: "worker",
        targetAgentId: "worker",
        requesterSessionKey: input.attempt.sessionKey!,
        context: {
          inheritedToolAllowlist: allow,
          inheritedToolDenylist: deny,
          delegatedToolDenyFloor: floor,
        },
      });
      expect(
        names.filter(createToolPolicyMatcher({ allow, deny: handoff.inheritedToolDenylist })),
      ).toEqual(expectedFallback);
    },
  );
});
