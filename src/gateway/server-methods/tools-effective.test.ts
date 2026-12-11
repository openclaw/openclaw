import { expectDefined } from "@openclaw/normalization-core";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { McpToolCatalog } from "../../agents/agent-bundle-mcp-catalog.types.js";
import * as conversationToolPolicyPipeline from "../../agents/conversation-tool-policy-pipeline.js";
import * as toolSchemaRuntime from "../../agents/embedded-agent-runner/tool-schema-runtime.js";
import type { SandboxToolPolicy } from "../../agents/sandbox/types.js";
import { createStubTool } from "../../agents/test-helpers/agent-tool-stubs.js";
import { makeProviderModelFixture } from "../../agents/test-helpers/provider-model-fixture.js";
import type { EffectiveToolInventoryResult as ToolsEffectivePayload } from "../../agents/tools-effective-inventory.types.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { createPluginRecord } from "../../plugins/status.test-helpers.js";
import { setPluginToolMeta } from "../../plugins/tool-metadata.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import {
  activePlacement,
  localPlacement,
} from "../worker-environments/placement-suite.test-support.js";
import type { SessionWorkerPlacementContext } from "../worker-environments/session-placement-lifecycle.js";
import { fixedStoreOwnershipConfig } from "./sessions-fixed-store.test-support.js";
import { makeCoreInventory, makeMcpTool } from "./tools-effective.fixtures.test-support.js";
import { toolsEffectiveHandlers, testing } from "./tools-effective.js";

type InventoryModule = typeof import("../../agents/tools-effective-inventory.js");
type SessionLookup = typeof import("../session-utils.js").loadGatewaySessionEntryReadOnlyAsync;
type SessionMcpRuntimeView = Pick<
  NonNullable<
    ReturnType<typeof import("../../agents/agent-bundle-mcp-tools.js").peekSessionMcpRuntime>
  >,
  "configFingerprint" | "peekCatalog" | "workspaceDir"
>;
type SessionRead = Awaited<ReturnType<SessionLookup>>;

function makeSession(
  entry: Partial<NonNullable<SessionRead["entry"]>> = {},
  overrides: Partial<SessionRead> = {},
): SessionRead {
  const canonicalKey = overrides.canonicalKey ?? "main:abc";
  return {
    cfg: {},
    agentId: "main",
    storePath: "/tmp/sessions.json",
    store: {},
    canonicalKey,
    entry: { sessionId: "session-1", updatedAt: 1, ...entry },
    storeKeys: [canonicalKey],
    legacyKey: undefined,
    ...overrides,
  };
}

const runtimeMocks = vi.hoisted(() => ({
  deliveryContextFromSession: vi.fn(() => ({
    channel: "telegram",
    to: "channel-1",
    accountId: "acct-1",
    threadId: "thread-2",
  })),
  applyFinalEffectiveToolPolicy: vi.fn<
    typeof import("../../agents/embedded-agent-runner/effective-tool-policy.js").applyFinalEffectiveToolPolicy
  >((params) => params.bundledTools),
  buildBundleMcpToolsFromCatalog: vi.fn<
    typeof import("../../agents/agent-bundle-mcp-tools.js").buildBundleMcpToolsFromCatalog
  >(() => []),
  getActivePluginChannelRegistryVersion: vi.fn(() => 1),
  getActivePluginRegistryVersion: vi.fn(() => 1),
  getRegisteredAgentHarness: vi.fn(),
  resolveRuntimeConfigCacheKey: vi.fn(() => "runtime:1:test"),
  resolveAgentDir: vi.fn(() => "/tmp/agents/main/agent"),
  loadSessionEntry: vi.fn<
    (...args: Parameters<SessionLookup>) => Awaited<ReturnType<SessionLookup>>
  >(() => makeSession()),
  peekSessionMcpRuntime: vi.fn<() => SessionMcpRuntimeView | undefined>(() => undefined),
  resolveSessionMcpConfigSummary: vi.fn(() => ({
    fingerprint: "mcp:1:test",
    pluginIdsByServer: new Map<string, string>(),
    serverNames: [] as string[],
  })),
  resolveAgentWorkspaceDir: vi.fn(() => "/tmp/workspace-main"),
  resolveEffectiveToolInventory: vi.fn<InventoryModule["resolveEffectiveToolInventory"]>(),
  readAcpSessionMetaForEntryAsync: vi.fn<
    typeof import("../../acp/runtime/session-meta-readonly.js").readAcpSessionMetaForEntryAsync
  >(async () => undefined),
  resolveReplyToMode: vi.fn<
    typeof import("../../auto-reply/reply/reply-threading.js").resolveReplyToMode
  >(() => "first"),
  resolveSessionAgentId: vi.fn(() => "main"),
  resolveSessionModelRef: vi.fn(() => ({ provider: "openai", model: "gpt-4.1" })),
  getConnectedNodePluginToolsVersion: vi.fn(() => 1),
  acquireEffectiveToolInventoryRuntimeModelContext: vi.fn<
    InventoryModule["acquireEffectiveToolInventoryRuntimeModelContext"]
  >(async () => ({
    run: (project) =>
      project({
        modelApi: "openai-responses",
        runtimeModel: makeProviderModelFixture({
          id: "gpt-4.1",
          provider: "openai",
          api: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
        }),
      }),
    [Symbol.asyncDispose]: vi.fn(async () => {}),
  })),
}));

vi.mock("../../acp/runtime/session-meta-readonly.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../acp/runtime/session-meta-readonly.js")>()),
  readAcpSessionMetaForEntryAsync: runtimeMocks.readAcpSessionMetaForEntryAsync,
}));
vi.mock("../../agents/agent-bundle-mcp-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-bundle-mcp-tools.js")>()),
  buildBundleMcpToolsFromCatalog: runtimeMocks.buildBundleMcpToolsFromCatalog,
  peekSessionMcpRuntime: runtimeMocks.peekSessionMcpRuntime,
  resolveSessionMcpConfigSummary: runtimeMocks.resolveSessionMcpConfigSummary,
}));
vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveAgentDir: runtimeMocks.resolveAgentDir,
  resolveAgentWorkspaceDir: runtimeMocks.resolveAgentWorkspaceDir,
  resolveSessionAgentId: runtimeMocks.resolveSessionAgentId,
}));
vi.mock("../../agents/embedded-agent-runner/effective-tool-policy.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../agents/embedded-agent-runner/effective-tool-policy.js")
  >()),
  applyFinalEffectiveToolPolicy: runtimeMocks.applyFinalEffectiveToolPolicy,
}));
vi.mock("../../agents/harness/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/harness/registry.js")>()),
  getRegisteredAgentHarness: runtimeMocks.getRegisteredAgentHarness,
}));
vi.mock("../../agents/tools-effective-inventory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/tools-effective-inventory.js")>()),
  resolveEffectiveToolInventory: runtimeMocks.resolveEffectiveToolInventory,
  acquireEffectiveToolInventoryRuntimeModelContext:
    runtimeMocks.acquireEffectiveToolInventoryRuntimeModelContext,
}));
vi.mock("../../auto-reply/reply/reply-threading.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/reply/reply-threading.js")>()),
  resolveReplyToMode: runtimeMocks.resolveReplyToMode,
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  resolveRuntimeConfigCacheKey: runtimeMocks.resolveRuntimeConfigCacheKey,
}));
vi.mock("../../plugins/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/runtime.js")>()),
  getActivePluginChannelRegistryVersion: runtimeMocks.getActivePluginChannelRegistryVersion,
  getActivePluginRegistryVersion: runtimeMocks.getActivePluginRegistryVersion,
}));
vi.mock("../../utils/delivery-context.read.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/delivery-context.read.js")>()),
  deliveryContextFromSession: runtimeMocks.deliveryContextFromSession,
}));
vi.mock("../session-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-utils.js")>()),
  resolveSessionModelRef: runtimeMocks.resolveSessionModelRef,
}));
// mock-isolation: effective-tool policy tests supply session metadata without a database worker.
vi.mock("../session-utils-store-worker.js", () => ({
  loadGatewaySessionEntryReadOnlyInWorker: async (
    params: Parameters<
      typeof import("../session-utils-store-worker.js").loadGatewaySessionEntryReadOnlyInWorker
    >[0],
  ) => runtimeMocks.loadSessionEntry(params.key, { agentId: params.agentId }),
}));
vi.mock("../node-plugin-tool-snapshot.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../node-plugin-tool-snapshot.js")>()),
  getConnectedNodePluginToolsVersion: runtimeMocks.getConnectedNodePluginToolsVersion,
}));

const { applyFinalEffectiveToolPolicy } = await vi.importActual<
  typeof import("../../agents/embedded-agent-runner/effective-tool-policy.js")
>("../../agents/embedded-agent-runner/effective-tool-policy.js");

type RespondCall = [boolean, unknown?, { code: number; message: string }?];
async function invokeTools(
  params: Record<string, unknown> = { sessionKey: "main:abc" },
  cfg: Record<string, unknown> = {},
  placementContext: SessionWorkerPlacementContext & { localEmbedded?: boolean } = {},
) {
  const respond = vi.fn();
  await expectDefined(
    toolsEffectiveHandlers["tools.effective"],
    "tools.effective handler",
  )({
    params,
    respond: respond as never,
    context: { getRuntimeConfig: () => cfg, ...placementContext } as never,
    client: null,
    req: { type: "req", id: "req-1", method: "tools.effective" },
    isWebchatConnect: () => false,
  });
  return respond;
}

function mockSession(
  entry: Partial<NonNullable<SessionRead["entry"]>>,
  overrides: Partial<SessionRead> = {},
) {
  runtimeMocks.loadSessionEntry.mockReturnValueOnce(makeSession(entry, overrides));
}

function resolveEffectiveToolInventoryArg(callIndex = 0): Record<string, unknown> | undefined {
  return runtimeMocks.resolveEffectiveToolInventory.mock.calls[callIndex]?.[0];
}

function firstRespondCall(respond: ReturnType<typeof vi.fn>): RespondCall | undefined {
  return respond.mock.calls[0] as RespondCall | undefined;
}

function payloadOf(respond: ReturnType<typeof vi.fn>) {
  return firstRespondCall(respond)?.[1] as ToolsEffectivePayload;
}

const makeMcpCatalog = () => ({ version: 1, generatedAt: 1, servers: {}, tools: [] });

function mockMcpConfigSummary(
  params: {
    fingerprint?: string;
    serverNames?: string[];
    pluginIdsByServer?: Map<string, string>;
  } = {},
): void {
  runtimeMocks.resolveSessionMcpConfigSummary.mockReturnValueOnce({
    fingerprint: params.fingerprint ?? "mcp:1:test",
    pluginIdsByServer: params.pluginIdsByServer ?? new Map(),
    serverNames: params.serverNames ?? ["reproProbe"],
  });
}

function mockWarmMcpRuntime(
  catalog: McpToolCatalog,
  params: { workspaceDir?: string; configFingerprint?: string } = {},
): void {
  runtimeMocks.peekSessionMcpRuntime.mockReturnValueOnce({
    workspaceDir: params.workspaceDir ?? "/tmp/workspace-main",
    configFingerprint: params.configFingerprint ?? "mcp:1:test",
    peekCatalog: () => catalog,
  });
}

function mockMcpTools(
  tools: ReturnType<typeof makeMcpTool>[],
  summary: Parameters<typeof mockMcpConfigSummary>[0] = {},
  catalog: McpToolCatalog = makeMcpCatalog(),
) {
  mockMcpConfigSummary(summary);
  mockWarmMcpRuntime(catalog);
  runtimeMocks.buildBundleMcpToolsFromCatalog.mockReturnValueOnce(tools);
}

function expectInvalidResponse(respond: ReturnType<typeof vi.fn>, message: string): void {
  const call = firstRespondCall(respond);
  expect(call?.[0]).toBe(false);
  expect(call?.[2]?.code).toBe(ErrorCodes.INVALID_REQUEST);
  expect(call?.[2]?.message).toContain(message);
}

function expectPayloadGroupIds(
  respond: ReturnType<typeof vi.fn>,
  ids: string[],
  noticeId?: string,
): void {
  const payload = payloadOf(respond);
  expect(payload?.groups?.map((group) => group.id)).toEqual(ids);
  if (noticeId) {
    expect(payload.notices?.[0]?.id).toBe(noticeId);
  }
}

function expectResponsesOk(...responds: Array<ReturnType<typeof vi.fn>>): void {
  for (const respond of responds) {
    expect(firstRespondCall(respond)?.[0]).toBe(true);
  }
}

describe("tools.effective handler", () => {
  afterEach(() => {
    memorySessionActorOwners.reset();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    for (const mock of Object.values(runtimeMocks)) {
      mock.mockReset();
    }
    testing.resetToolsEffectiveCacheForTest();
    runtimeMocks.resolveEffectiveToolInventory.mockResolvedValue(makeCoreInventory());
  });

  it("requires the current session identity even when effective tool bytes match", async () => {
    const params = { sessionKey: "main:abc" };
    const first = firstRespondCall(await invokeTools({ ...params, ifResponse: "" }));
    expect(first?.[0]).toBe(true);
    const { validator } = first?.[1] as { validator: string };
    expect(validator).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(firstRespondCall(await invokeTools({ ...params, ifResponse: validator }))?.[1]).toEqual({
      validator,
      unchanged: true,
    });
    mockSession({ sessionId: "replacement-session" });
    expect(
      firstRespondCall(await invokeTools({ ...params, ifResponse: validator }))?.[1],
    ).toMatchObject({ value: { agentId: "main" } });
  });

  it("rejects caller-supplied auth context params", async () => {
    expectInvalidResponse(
      await invokeTools({ sessionKey: "main:abc", senderIsOwner: true }),
      "invalid tools.effective params",
    );
    expect(runtimeMocks.loadSessionEntry).not.toHaveBeenCalled();
  });

  it("uses memory session facts and refuses inventory after its captured owner closes", async () => {
    vi.stubEnv("OPENCLAW_STATE_DIR", "/synthetic/effective-tools");
    const sessionKey = "agent:main:dashboard:incognito-tools";
    const owner = memorySessionActorOwners.get({
      agentId: "main",
      path: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main" }),
    });
    const actor = await owner.acquire(
      { sessionKey, database: owner.identity },
      { assertCurrent() {}, assertReadable() {} },
    );
    try {
      expect(
        (
          await actor.storage!.mutate(
            {
              type: "session.entry.create",
              input: { entry: { sessionId: "private-tools", updatedAt: 1, incognito: true } },
            },
            { assertCurrent() {}, authorize() {} },
          )
        ).kind,
      ).toBe("committed");
      const first = await invokeTools({ sessionKey });
      expect(firstRespondCall(first)?.[0]).toBe(true);
      expect(resolveEffectiveToolInventoryArg()?.sessionId).toBe("private-tools");
      expect(runtimeMocks.loadSessionEntry).not.toHaveBeenCalled();
      testing.resetToolsEffectiveCacheForTest();
      runtimeMocks.resolveEffectiveToolInventory.mockImplementationOnce(async () => {
        memorySessionActorOwners.closeDatabase(owner);
        return makeCoreInventory();
      });
      const second = await invokeTools({ sessionKey });
      expect(firstRespondCall(second)?.[0]).toBe(false);
    } finally {
      await actor.release();
    }
  });

  it("rejects unknown session keys", async () => {
    mockSession({}, { canonicalKey: "missing-session", entry: undefined });
    const respond = await invokeTools({ sessionKey: "missing-session" });
    expectInvalidResponse(respond, 'unknown session key "missing-session"');
  });

  it.each([
    ["sessionId", "session-2"],
    ["spawnedWorkspaceDir", "/tmp/workspace-sandbox"],
  ] as const)("invalidates fresh inventory when %s changes", async (field, value) => {
    runtimeMocks.resolveEffectiveToolInventory
      .mockResolvedValueOnce(makeCoreInventory({ id: "old_session_tool" }))
      .mockResolvedValueOnce(makeCoreInventory({ id: "new_session_tool" }));
    const first = await invokeTools();
    mockSession(field === "sessionId" ? { sessionId: value } : { spawnedWorkspaceDir: value });
    const second = await invokeTools();
    expect(payloadOf(first)).toMatchObject({ groups: [{ tools: [{ id: "old_session_tool" }] }] });
    expect(payloadOf(second)).toMatchObject({ groups: [{ tools: [{ id: "new_session_tool" }] }] });
    expect(runtimeMocks.resolveEffectiveToolInventory).toHaveBeenCalledTimes(2);
    const inventoryField = field === "sessionId" ? "sessionId" : "workspaceDir";
    expect(resolveEffectiveToolInventoryArg(1)?.[inventoryField]).toBe(value);
  });

  it("updates returned web_search availability when only the saved override changes", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    onTestFinished(() => clock.mockRestore());
    const { resolveEffectiveToolInventory } = await vi.importActual<InventoryModule>(
      "../../agents/tools-effective-inventory.js",
    );
    runtimeMocks.resolveEffectiveToolInventory.mockImplementation(resolveEffectiveToolInventory);
    const cfg: OpenClawConfig = {
      tools: { web: { search: { enabled: true, provider: "brave" } } },
    };
    // Keep all other cache inputs and time fixed across both override transitions.
    for (const webSearch of [undefined, false, true, undefined]) {
      mockSession({ toolOverrides: { webSearch } }, { cfg });
      const respond = await invokeTools({ sessionKey: "main:abc" }, cfg);
      expectResponsesOk(respond);
      const payload = payloadOf(respond);
      const toolIds = payload.groups?.flatMap((group) => group.tools?.map((tool) => tool.id) ?? []);
      expect(toolIds?.includes("web_search")).toBe(webSearch !== false);
    }
  });

  it("previews managed GitHub tools through the real inventory without credential discovery", async () => {
    const { resolveEffectiveToolInventory } = await vi.importActual<InventoryModule>(
      "../../agents/tools-effective-inventory.js",
    );
    runtimeMocks.resolveEffectiveToolInventory.mockImplementation(resolveEffectiveToolInventory);
    // Keep the session and cache clock fixed while its selected runtime changes.
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    onTestFinished(() => clock.mockRestore());
    for (const scenario of [
      { runtime: "openclaw", historical: "external", expected: true },
      { runtime: "external", historical: "openclaw", expected: false },
      { runtime: "codex", expected: true },
      { runtime: "copilot", expected: true },
      { runtime: "openclaw", localEmbedded: true, expected: false },
      { runtime: "openclaw", acp: true, expected: false },
      { runtime: "openclaw", expected: true },
      { runtime: "openclaw", requiredSandbox: true, expected: true },
      { runtime: "openclaw", denied: true, expected: false },
    ]) {
      const cfg: OpenClawConfig = {
        agents: {
          defaults: {
            models: { "openai/gpt-4.1": { agentRuntime: { id: scenario.runtime } } },
          },
        },
        tools: {
          deny: [
            "gateway",
            "nodes",
            ...(scenario.denied ? ["github_publish", "github_identity_status"] : []),
          ],
        },
      };
      mockSession(
        {
          agentHarnessId: scenario.historical,
          sandbox: scenario.requiredSandbox ? "required" : undefined,
        },
        { cfg },
      );
      runtimeMocks.readAcpSessionMetaForEntryAsync.mockResolvedValue(
        scenario.acp
          ? {
              backend: "acpx",
              agent: "main",
              runtimeSessionName: "main:abc",
              mode: "persistent",
              state: "idle",
              lastActivityAt: 1,
            }
          : undefined,
      );
      const respond = await invokeTools({ sessionKey: "main:abc" }, cfg, {
        localEmbedded: scenario.localEmbedded,
      });
      expectResponsesOk(respond);
      const tools = payloadOf(respond).groups.flatMap((group) => group.tools);
      expect(tools.some((tool) => tool.id === "gateway" || tool.id === "nodes")).toBe(false);
      const githubTools = tools.filter((tool) => tool.id.startsWith("github_"));
      expect(githubTools.map((tool) => tool.id)).toEqual(
        scenario.expected
          ? scenario.requiredSandbox
            ? ["github_publish"]
            : ["github_identity_status", "github_publish"]
          : [],
      );
      if (scenario.expected) {
        const description = expectDefined(
          githubTools.find((tool) => tool.id === "github_publish"),
          "GitHub publication preview",
        ).rawDescription;
        for (const action of [
          "readiness",
          "inspect_pr",
          "prepare_pr",
          "refresh_base",
          "upload_evidence",
          "merge",
        ]) {
          expect(description).toContain(action);
        }
        expect(description).toContain("prepared runtime");
        expect(description).toContain("previewing them grants no execution authority");
      }
    }
  });

  it("keeps cached GitHub previews separate when the selected runtime changes", async () => {
    const { resolveEffectiveToolInventory } = await vi.importActual<InventoryModule>(
      "../../agents/tools-effective-inventory.js",
    );
    runtimeMocks.resolveEffectiveToolInventory.mockImplementation(resolveEffectiveToolInventory);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    onTestFinished(() => clock.mockRestore());
    const cfg: OpenClawConfig = {
      plugins: {
        entries: { codex: { config: { codexDynamicToolsExclude: [" GitHub_Publish "] } } },
      },
    };
    for (const runtime of ["openclaw", "codex", "openclaw"]) {
      mockSession({ agentRuntimeOverride: runtime }, { cfg });
      const respond = await invokeTools({ sessionKey: "main:abc" }, cfg);
      expectResponsesOk(respond);
      const githubIds = payloadOf(respond)
        .groups.flatMap((group) => group.tools)
        .filter((tool) => tool.id === "github_identity_status" || tool.id === "github_publish")
        .map((tool) => tool.id);
      expect(githubIds).toEqual(
        runtime === "codex"
          ? ["github_identity_status"]
          : ["github_identity_status", "github_publish"],
      );
    }
    expect(runtimeMocks.resolveEffectiveToolInventory).toHaveBeenCalledTimes(2);
  });

  it("refreshes partial GitHub previews when the Codex owner gains preview metadata", async () => {
    const { resolveEffectiveToolInventory } = await vi.importActual<InventoryModule>(
      "../../agents/tools-effective-inventory.js",
    );
    runtimeMocks.resolveEffectiveToolInventory.mockImplementation(resolveEffectiveToolInventory);
    const temp = createTempDirTracker();
    onTestFinished(temp.cleanup);
    const registrySnapshot = captureActivePluginRegistrySnapshot();
    onTestFinished(() => restoreActivePluginRegistrySnapshot(registrySnapshot));
    const registry = createEmptyPluginRegistry();
    const rootDir = temp.make("codex-without-preview-");
    registry.plugins.push(
      createPluginRecord({
        id: "codex",
        origin: "global",
        version: "2026.9.7",
        rootDir,
        source: `${rootDir}/index.js`,
      }),
    );
    setActivePluginRegistry(registry);
    runtimeMocks.getActivePluginRegistryVersion.mockReturnValue(1);
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    onTestFinished(() => clock.mockRestore());
    const cfg: OpenClawConfig = {};
    mockSession({ agentRuntimeOverride: "codex" }, { cfg });
    const partial = await invokeTools({ sessionKey: "main:abc" }, cfg);
    expectResponsesOk(partial);
    const tools = payloadOf(partial).groups.flatMap((group) => group.tools);
    expect(tools.some((tool) => tool.id === "read")).toBe(true);
    expect(tools.some((tool) => tool.id === "github_publish")).toBe(false);
    expect(tools.some((tool) => tool.id === "github_identity_status")).toBe(false);
    expect(payloadOf(partial).notices).toContainEqual(
      expect.objectContaining({ id: "codex-github-preview-unavailable" }),
    );

    restoreActivePluginRegistrySnapshot(registrySnapshot);
    runtimeMocks.getActivePluginRegistryVersion.mockReturnValue(2);
    const upgraded = await invokeTools({ sessionKey: "main:abc" }, cfg);
    expectResponsesOk(upgraded);
    expect(
      payloadOf(upgraded).groups.flatMap((group) => group.tools.map((tool) => tool.id)),
    ).toEqual(expect.arrayContaining(["github_identity_status", "github_publish"]));
    expect(payloadOf(upgraded).notices ?? []).not.toContainEqual(
      expect.objectContaining({ id: "codex-github-preview-unavailable" }),
    );
  });

  it.each(["prepare_pr", "inspect_pr"])(
    "limits the GitHub preview to permitted %s actions",
    async (action) => {
      const { resolveEffectiveToolInventory } = await vi.importActual<InventoryModule>(
        "../../agents/tools-effective-inventory.js",
      );
      runtimeMocks.resolveEffectiveToolInventory.mockImplementation(resolveEffectiveToolInventory);
      const cfg: OpenClawConfig = {
        tools: {
          gatewayPolicy: {
            allow: ["github_publish"],
            actions: { github_publish: [action, "not_an_action"] },
          },
        },
      };
      mockSession({}, { cfg });
      const respond = await invokeTools({ sessionKey: "main:abc" }, cfg);
      expectResponsesOk(respond);
      const tool = payloadOf(respond)
        .groups.flatMap((group) => group.tools)
        .find((candidate) => candidate.id === "github_publish");
      expect(tool).toBeDefined();
      expect(tool?.rawDescription).toContain(action);
      expect(tool?.rawDescription).not.toContain("merge");
      expect(tool?.rawDescription).not.toContain("not_an_action");
      expect(tool?.rawDescription).not.toContain(
        action === "prepare_pr" ? "inspect_pr" : "prepare_pr",
      );
    },
  );

  it("coalesces identical base inventory cache misses while inventory resolution is pending", async () => {
    const buildSteps = vi.spyOn(
      conversationToolPolicyPipeline,
      "buildConversationToolPolicyPipelineSteps",
    );
    onTestFinished(() => buildSteps.mockRestore());
    const [first, second] = await Promise.all([invokeTools(), invokeTools()]);
    const warm = await invokeTools();
    expect(runtimeMocks.resolveEffectiveToolInventory).toHaveBeenCalledTimes(1);
    expectResponsesOk(first, second, warm);
    expect(buildSteps).toHaveBeenCalledTimes(0);
  });

  it("returns stale cached base inventory immediately while refreshing in the background", async () => {
    let now = 1_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    onTestFinished(() => clock.mockRestore());
    const stalePayload = makeCoreInventory({ id: "read" });
    const refreshedPayload = makeCoreInventory();
    runtimeMocks.resolveEffectiveToolInventory
      .mockResolvedValueOnce(stalePayload)
      .mockResolvedValueOnce(refreshedPayload);

    await invokeTools();
    now += 11_000;

    const stale = await invokeTools();

    expect(firstRespondCall(stale)?.[1]).toBe(stalePayload);
    expect(runtimeMocks.resolveEffectiveToolInventory).toHaveBeenCalledTimes(1);

    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(runtimeMocks.resolveEffectiveToolInventory).toHaveBeenCalledTimes(2);

    const fresh = await invokeTools();
    expect(firstRespondCall(fresh)?.[1]).toBe(refreshedPayload);
  });

  it("reports configured MCP servers as not connected without starting them", async () => {
    mockMcpConfigSummary({ serverNames: ["zeta", "alpha"] });
    const respond = await invokeTools();

    expectPayloadGroupIds(respond, ["core"], "mcp-not-yet-connected");
    const notice = payloadOf(respond).notices?.[0];
    expect(notice?.message).toContain('"alpha", "zeta"');
    expect(notice?.servers).toEqual(["alpha", "zeta"]);
  });

  it.each<{
    name: string;
    required: boolean;
    sandboxTools?: SandboxToolPolicy;
    allowed: boolean;
    read: boolean;
  }>([
    { name: "ordinary", required: false, allowed: true, read: true },
    { name: "required", required: true, allowed: false, read: true },
    {
      name: "empty allow",
      required: true,
      sandboxTools: { allow: [], deny: [] },
      allowed: true,
      read: true,
    },
    {
      name: "deny all",
      required: true,
      sandboxTools: { deny: ["*"] },
      allowed: false,
      read: false,
    },
  ])(
    "applies saved sandbox policy to core and warm MCP tools ($name)",
    async ({ required, sandboxTools, allowed, read }) => {
      const { resolveEffectiveToolInventory } = await vi.importActual<InventoryModule>(
        "../../agents/tools-effective-inventory.js",
      );
      runtimeMocks.resolveEffectiveToolInventory.mockImplementation(resolveEffectiveToolInventory);
      runtimeMocks.applyFinalEffectiveToolPolicy.mockImplementation(applyFinalEffectiveToolPolicy);
      const cfg: OpenClawConfig = {
        agents: { defaults: { sandbox: { mode: "off" } } },
        tools: {
          web: { search: { enabled: true, provider: "brave" } },
          sandbox: { tools: sandboxTools },
        },
      };
      mockSession({ sandbox: required ? "required" : undefined, sandboxMode: "off" }, { cfg });
      mockMcpTools([makeMcpTool()]);
      const respond = await invokeTools({ sessionKey: "main:abc" }, cfg);
      expectResponsesOk(respond);
      const ids = new Set(
        payloadOf(respond).groups.flatMap((group) => group.tools.map((tool) => tool.id)),
      );
      expect(ids.has("read")).toBe(read);
      expect([ids.has("web_search"), ids.has("reproProbe__probe_tool")]).toEqual([
        allowed,
        allowed,
      ]);
    },
  );

  it("separates saved sandbox modes across in-flight and warm inventory requests", async () => {
    const { resolveEffectiveToolInventory } = await vi.importActual<InventoryModule>(
      "../../agents/tools-effective-inventory.js",
    );
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    runtimeMocks.resolveEffectiveToolInventory.mockImplementation(async (params) => {
      started.resolve();
      await release.promise;
      return resolveEffectiveToolInventory(params);
    });
    const cfg: OpenClawConfig = {
      agents: { defaults: { sandbox: { mode: "all" } } },
      tools: { web: { search: { enabled: true, provider: "brave" } } },
    };
    mockSession({ sandboxMode: "off" }, { cfg });
    const ordinary = invokeTools({ sessionKey: "main:abc" }, cfg);
    mockSession({}, { cfg });
    const sandboxed = invokeTools({ sessionKey: "main:abc" }, cfg);
    await awaitGateBeforeSettlement(started.promise, ordinary, "inventory did not start");
    release.resolve();
    const responses = await Promise.all([ordinary, sandboxed]);
    mockSession({ sandboxMode: "off" }, { cfg });
    responses.push(await invokeTools({ sessionKey: "main:abc" }, cfg));
    expectResponsesOk(...responses);
    expect(
      responses.map((respond) =>
        payloadOf(respond).groups.some((group) =>
          group.tools.some((tool) => tool.id === "web_search"),
        ),
      ),
    ).toEqual([true, false, true]);
    expect(runtimeMocks.resolveEffectiveToolInventory).toHaveBeenCalledTimes(2);
  });

  it.each(["matched", "wrong agent", "wrong key", "worker turn", "inactive"])(
    "projects remote-exec sandbox policy with local mode off (%s)",
    async (scenario) => {
      const placement =
        scenario === "inactive"
          ? localPlacement()
          : activePlacement("session-1", {
              executionMode: scenario === "worker turn" ? "worker-turn" : "remote-exec",
              agentId: scenario === "wrong agent" ? "other" : "main",
              sessionKey: scenario === "wrong key" ? "agent:main:other" : "main:abc",
            });
      const getManyAsync = vi.fn(async () => new Map([["session-1", placement]]));
      const getMany = vi.fn(() => new Map());
      const prepareRuntimeRefresh = vi.fn();
      mockSession(
        { sandboxMode: "off" },
        { cfg: { agents: { defaults: { sandbox: { mode: "off" } } } } },
      );
      mockMcpTools([makeMcpTool()]);
      runtimeMocks.applyFinalEffectiveToolPolicy.mockImplementation(applyFinalEffectiveToolPolicy);
      const respond = await invokeTools(
        undefined,
        {},
        {
          workerSessionPlacementService: { getMany, getManyAsync, prepareRuntimeRefresh },
        },
      );
      expectResponsesOk(respond);
      expect(payloadOf(respond).groups.some((group) => group.source === "mcp")).toBe(
        scenario !== "matched",
      );
      expect(getManyAsync).toHaveBeenCalledWith(["session-1"]);
      expect(getMany).not.toHaveBeenCalled();
      expect(prepareRuntimeRefresh).not.toHaveBeenCalled();
    },
  );

  it("applies inherited MCP denies from the session entry already read by the request", async () => {
    const sessionKey = "agent:main:subagent:prepared-policy";
    const store = "/tmp/tools-effective-prepared-policy/sessions.sqlite";
    mockSession(
      {
        sessionId: "prepared-policy-session",
        spawnDepth: 1,
        spawnedBy: "agent:main:main",
        inheritedToolPolicyVersion: 1,
        inheritedToolDeny: ["reproProbe__probe_tool"],
      },
      { cfg: { session: { store } }, storePath: store, canonicalKey: sessionKey },
    );
    mockMcpTools([makeMcpTool()]);
    runtimeMocks.applyFinalEffectiveToolPolicy.mockImplementationOnce(
      applyFinalEffectiveToolPolicy,
    );

    const respond = await invokeTools({ sessionKey });

    expect(firstRespondCall(respond)?.[0]).toBe(true);
    expectPayloadGroupIds(respond, ["core"]);
    expect(runtimeMocks.loadSessionEntry).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "uses only the native harness catalog (available: %s)",
    async (available) => {
      const toolOverrides = { mcpToolsDeny: { docs: ["delete"] } };
      mockSession({ agentHarnessId: "codex", toolOverrides });
      mockMcpConfigSummary({ pluginIdsByServer: new Map([["reproProbe", "installed-probe"]]) });
      const catalog = makeMcpCatalog();
      const loadMcpToolCatalog = vi.fn().mockResolvedValue(available ? catalog : undefined);
      runtimeMocks.getRegisteredAgentHarness.mockReturnValueOnce({
        harness: { loadMcpToolCatalog },
      });
      runtimeMocks.buildBundleMcpToolsFromCatalog.mockReturnValueOnce([makeMcpTool()]);
      if (!available) {
        mockWarmMcpRuntime(makeMcpCatalog());
      }
      const respond = await invokeTools();
      expect(loadMcpToolCatalog).toHaveBeenCalledWith({
        config: {},
        agentId: "main",
        sessionId: "session-1",
        sessionKey: "main:abc",
        workspaceDir: "/tmp/workspace-main",
        mcpServerNames: ["reproProbe"],
        toolOverrides,
      });
      if (available) {
        expect(runtimeMocks.buildBundleMcpToolsFromCatalog).toHaveBeenCalledWith({
          catalog,
          reservedToolNames: ["exec"],
          includeSessionDenied: true,
        });
        expectPayloadGroupIds(respond, ["core", "mcp"]);
        expect(payloadOf(respond).groups[1]?.tools[0]?.pluginId).toBe("installed-probe");
      } else {
        expectPayloadGroupIds(respond, ["core"], "mcp-not-yet-connected");
      }
      expect(runtimeMocks.peekSessionMcpRuntime).not.toHaveBeenCalled();
    },
  );

  it("preserves MCP inventory ownership and fallback without loading registry metadata", async () => {
    const registrySnapshot = captureActivePluginRegistrySnapshot();
    onTestFinished(() => restoreActivePluginRegistrySnapshot(registrySnapshot));
    const registry = createEmptyPluginRegistry();
    const readMetadata = vi.fn(() => []);
    Object.defineProperty(registry, "toolMetadata", { get: readMetadata });
    setActivePluginRegistry(registry);
    const normalizeTools = vi
      .spyOn(toolSchemaRuntime, "normalizeProviderToolSchemas")
      .mockImplementation((options) => options.tools);
    onTestFinished(() => normalizeTools.mockRestore());
    let acquisitions = 0;
    let mcpProjections = 0;
    runtimeMocks.acquireEffectiveToolInventoryRuntimeModelContext.mockImplementation(async () => {
      const isMcpProjection = ++acquisitions === 2;
      return {
        run: (project) => {
          const metadataReads = readMetadata.mock.calls.length;
          const result = project({
            modelApi: "openai-responses",
            runtimeModel: makeProviderModelFixture({
              id: "gpt-4.1",
              provider: "openai",
              api: "openai-responses",
              baseUrl: "https://api.openai.com/v1",
            }),
          });
          if (isMcpProjection) {
            expect(readMetadata.mock.calls).toHaveLength(metadataReads);
            mcpProjections += 1;
          }
          return result;
        },
        [Symbol.asyncDispose]: vi.fn(async () => {}),
      };
    });
    const tool = {
      ...createStubTool("fixture__lookup"),
      label: "Lookup",
      displaySummary: "Search the fixture.",
    };
    setPluginToolMeta(tool, {
      pluginId: "fixture-plugin",
      optional: false,
      mcp: {
        serverName: "fixture",
        safeServerName: "fixture",
        toolName: "lookup",
        operation: "tool",
        deniedBySession: true,
      },
    });
    mockMcpConfigSummary({
      serverNames: ["fixture"],
      pluginIdsByServer: new Map([["fixture", "installed-owner"]]),
    });
    mockWarmMcpRuntime(makeMcpCatalog());
    runtimeMocks.buildBundleMcpToolsFromCatalog.mockReturnValueOnce([
      tool,
      { ...createStubTool("other_lookup"), label: "Lookup", description: "Another lookup." },
      {
        ...createStubTool("invalid"),
        label: "Invalid",
        description: "Invalid schema",
        parameters: Type.Array(Type.String()),
      },
    ]);

    const respond = await invokeTools();

    expectResponsesOk(respond);
    expectPayloadGroupIds(respond, ["core", "mcp"]);
    const payload = payloadOf(respond);
    expect(payload.groups[1]?.tools[0]).toEqual({
      id: "fixture__lookup",
      label: "Lookup (installed-owner)",
      description: "Search the fixture.",
      rawDescription: "Search the fixture.",
      source: "mcp",
      pluginId: "installed-owner",
      mcpServer: "fixture",
      mcpToolName: "lookup",
      deniedBySession: true,
    });
    expect(payload.groups[1]?.tools[1]?.label).toBe("Lookup (bundle-mcp)");
    expect(payload.notices?.[0]?.message).toContain('Tool "invalid" from plugin "bundle-mcp"');
    expect(normalizeTools).toHaveBeenCalledWith(
      expect.objectContaining({ allowRuntimePluginLoad: false }),
    );
    expect(acquisitions).toBe(2);
    expect(mcpProjections).toBe(1);
  });

  it("preserves raw MCP identities and session denials across sanitized collisions", async () => {
    const enabled = makeMcpTool(undefined, {
      name: "collision__alpha-",
      label: "Alpha bang",
      toolName: "alpha!",
      serverName: "collision",
      deniedBySession: false,
    });
    const denied = makeMcpTool(undefined, {
      name: "collision__alpha--2",
      label: "Alpha question",
      toolName: "alpha?",
      serverName: "collision",
      deniedBySession: true,
    });
    mockMcpTools([enabled, denied], { serverNames: ["collision"] });
    const payload = payloadOf(await invokeTools());
    expect(payload?.groups?.[0]?.tools?.[0]).toEqual({
      id: "exec",
      label: "Exec",
      description: "Run shell commands",
      rawDescription: "Run shell commands",
      source: "core",
    });
    expect(payload?.groups?.[1]?.tools).toMatchObject([
      { id: "collision__alpha-", mcpServer: "collision", mcpToolName: "alpha!" },
      {
        id: "collision__alpha--2",
        mcpServer: "collision",
        mcpToolName: "alpha?",
        deniedBySession: true,
      },
    ]);
  });

  it("quarantines warm MCP tools with schemas the runtime cannot project", async () => {
    mockMcpTools([makeMcpTool({ type: "array", items: { type: "string" } })]);

    const respond = await invokeTools();

    expectPayloadGroupIds(respond, ["core"], "unsupported-tool-schema:reproProbe__probe_tool");
  });

  it.each(["empty", "mixed"])(
    "reports unavailable MCP servers with a %s catalog without losing base notices",
    async (kind) => {
      const baseNotice: NonNullable<ToolsEffectivePayload["notices"]>[number] = {
        id: "base-notice",
        severity: "info",
        message: "Keep the base notice",
      };
      const base = { ...makeCoreInventory(), notices: [baseNotice] };
      const diagnostic = {
        serverName: "offline",
        safeServerName: "offline",
        launchSummary: "https://mcp.example.invalid/mcp",
        message:
          "unavailable; retry after 2026-09-25T12:00:30.000Z; check reachability or reload MCP",
      };
      runtimeMocks.resolveEffectiveToolInventory.mockResolvedValueOnce(base);
      mockMcpTools(
        kind === "empty" ? [] : [makeMcpTool()],
        { serverNames: ["offline", "reproProbe"] },
        { ...makeMcpCatalog(), diagnostics: [diagnostic] },
      );

      const respond = await invokeTools();

      expectPayloadGroupIds(respond, kind === "empty" ? ["core"] : ["core", "mcp"]);
      const payload = payloadOf(respond);
      expect(payload.notices).toEqual([
        baseNotice,
        {
          id: "mcp-server-diagnostic:offline",
          severity: "warning",
          message: `MCP server "offline": ${diagnostic.message}`,
          servers: ["offline"],
        },
      ]);
      expect(base.notices).toEqual([baseNotice]);
    },
  );

  it("keeps usable MCP tools and ordered quarantine notices without changing the cached base", async () => {
    const base: ToolsEffectivePayload = {
      ...makeCoreInventory(),
      notices: [{ id: "base-notice", severity: "info", message: "Keep the base notice" }],
    };
    const originalBase = structuredClone(base);
    Object.freeze(base.groups);
    Object.freeze(base.notices);
    Object.freeze(base);
    runtimeMocks.resolveEffectiveToolInventory.mockResolvedValueOnce(base);
    const invalid = makeMcpTool({ type: "array", items: { type: "string" } });
    invalid.name = "reproProbe__invalid";
    mockMcpTools([makeMcpTool(), invalid]);

    const respond = await invokeTools();

    expectPayloadGroupIds(respond, ["core", "mcp"]);
    const payload = payloadOf(respond);
    expect(payload.groups?.[1]?.tools?.map((tool) => tool.id)).toEqual(["reproProbe__probe_tool"]);
    expect(payload.notices?.map((notice) => notice.id)).toEqual([
      "base-notice",
      "unsupported-tool-schema:reproProbe__invalid",
    ]);
    expect(base).toEqual(originalBase);
  });

  it("does not project stale MCP catalogs after config changes", async () => {
    mockMcpConfigSummary({ fingerprint: "mcp:2:test" });
    mockWarmMcpRuntime(makeMcpCatalog(), { configFingerprint: "mcp:1:test" });

    const respond = await invokeTools();

    expectPayloadGroupIds(respond, ["core"], "mcp-stale-catalog");
    expect(runtimeMocks.buildBundleMcpToolsFromCatalog).not.toHaveBeenCalled();
  });

  it("rejects unknown agent ids before loading the session", async () => {
    const respond = await invokeTools({ sessionKey: "main:abc", agentId: "other" });
    expectInvalidResponse(respond, 'unknown agent id "other"');
    expect(runtimeMocks.loadSessionEntry).not.toHaveBeenCalled();
  });

  it("loads a bare session through the persisted fixed-store owner", async () => {
    const cfg: OpenClawConfig = fixedStoreOwnershipConfig("/tmp/shared-sessions.sqlite");
    const entry = { sessionId: "session-ops-global", updatedAt: 1 };
    mockSession(entry, {
      cfg,
      agentId: "ops",
      canonicalKey: "global",
      store: { global: entry },
      storePath: "/tmp/shared-sessions.sqlite",
    });
    runtimeMocks.resolveSessionAgentId.mockReturnValue("ops");

    const respond = await invokeTools({ sessionKey: "global" }, cfg);

    expect(runtimeMocks.loadSessionEntry).toHaveBeenCalledWith("global", { agentId: "ops" });
    expect(firstRespondCall(respond)?.[0]).toBe(true);
    expect(resolveEffectiveToolInventoryArg()?.agentId).toBe("ops");
  });
});
