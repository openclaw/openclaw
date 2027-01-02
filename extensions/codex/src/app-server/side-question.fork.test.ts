import "./side-question.test-support.js";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { initializeGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import {
  createAdmittedHostCapabilityTestFixture,
  createMockPluginRegistry,
  useProviderToolSchemaRuntimeForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  captureRuntimeConfigAsyncReader,
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { recordThreadSettings, recordCodexTurnForkSettings } from "./client-fork-settings.js";
import { ensureCodexAppServerClientRuntime } from "./client-runtime.js";
import { codexTestTurnIds } from "./codex-app-server.test-fixtures.js";
import {
  isJsonObject,
  type CodexThreadStartParams,
  type CodexTurnStartParams,
} from "./protocol.js";
import { buildCodexRingZeroThreadConfigPatch } from "./thread-requests.js";

const {
  createFakeClient,
  getSharedCodexAppServerClientMock,
  readCodexAppServerBindingMock,
  runCodexAppServerSideQuestion,
  sideParams,
  toolExecuteMock,
  turnCompleted,
  useSideQuestionTestSetup,
} = await import("./side-question.test-support.js");

beforeAll(async () => {
  setRuntimeConfigSnapshot({});
  await captureRuntimeConfigAsyncReader()();
});
afterAll(() => clearRuntimeConfigSnapshot());

useProviderToolSchemaRuntimeForTest(["openai", "codex", "lmstudio"]);

async function createDeniedSideQuestion(
  options: Parameters<typeof createFakeClient>[0] = {},
  params: Parameters<typeof sideParams>[0] = {},
  nativeHookRelay?: NonNullable<
    Parameters<typeof runCodexAppServerSideQuestion>[1]
  >["nativeHookRelay"],
) {
  const host = await createAdmittedHostCapabilityTestFixture(
    { runId: "run-side-1" },
    { toolCalls: "deny" },
  );
  const client = createFakeClient(options);
  ensureCodexAppServerClientRuntime(client, { agentDir: "/tmp/agent" });
  const baseRequest = client.request.getMockImplementation()!;
  client.request.mockImplementation(async (method, requestParams) =>
    method === "configRequirements/read"
      ? { requirements: null }
      : method === "mcpServerStatus/list"
        ? { data: [], nextCursor: null }
        : baseRequest(method, requestParams),
  );
  getSharedCodexAppServerClientMock.mockResolvedValue(client);
  return {
    client,
    start: () =>
      runCodexAppServerSideQuestion(
        sideParams({
          ...params,
          toolCalls: "deny",
          hostCapabilities: host.hostCapabilities,
          opts: { runId: "run-side-1" },
        }),
        {
          nativeHookRelay,
          pluginConfig: {
            appServer: { directToolEndpoints: ["https://inference.example.test/v1"] },
          },
        },
      ),
    [Symbol.dispose]() {
      client.close();
      host.closeHost();
      host.closeAdmission();
    },
  };
}

describe("runCodexAppServerSideQuestion cache-parity fork", () => {
  useSideQuestionTestSetup();
  it.each([
    { webSearch: "live", restricted: false, nativeHookRelay: { enabled: true } },
    { webSearch: "cached", restricted: false, nativeHookRelay: { enabled: false } },
    { webSearch: "indexed", restricted: false, nativeHookRelay: undefined },
    { webSearch: "disabled", restricted: true, nativeHookRelay: { enabled: true } },
  ])(
    "denies tools with parent search=$webSearch restricted=$restricted",
    async ({ webSearch, restricted, nativeHookRelay }) => {
      readCodexAppServerBindingMock.mockReturnValue({
        ...readCodexAppServerBindingMock(),
        dynamicToolsContainDeferred: false,
        nativeToolPolicyRestricted: restricted ? true : undefined,
      });
      const agentEnd = vi.fn();
      const beforeFinalize = vi.fn();
      initializeGlobalHookRunner(
        createMockPluginRegistry([
          { hookName: "agent_end", handler: agentEnd },
          { hookName: "before_agent_finalize", handler: beforeFinalize },
        ]),
      );
      const turnStarted = createDeferred<void>();
      using fixture = await createDeniedSideQuestion(
        { completeTurn: false, onTurnStart: () => turnStarted.resolve() },
        { toolsAllow: [] },
        nativeHookRelay,
      );
      const { client, start } = fixture;
      const parentPolicy = {
        model: "gpt-5.5",
        cwd: "/tmp/parent-workspace",
        runtimeWorkspaceRoots: ["/tmp/parent-root"],
        approvalPolicy: "never",
        approvalsReviewer: "guardian_subagent",
        serviceTier: "priority",
      } satisfies CodexThreadStartParams;
      const parentThread: CodexThreadStartParams = {
        ...parentPolicy,
        modelProvider: "openai",
        permissions: "parent-permissions",
        baseInstructions: "Effective parent base after a cold resume.",
        developerInstructions: "Exact parent generic policy and workspace instructions.",
        config: {
          ...(restricted
            ? {
                ...buildCodexRingZeroThreadConfigPatch({ toolsAllow: ["openclaw"] }, true),
                "features.hooks": true,
              }
            : {
                web_search: webSearch,
                "features.code_mode": true,
                "features.computer_use": true,
                "features.image_generation": true,
                "features.custom_parent_feature": true,
              }),
          "features.sleep_tool": { enabled: true, mode: "always_on" },
          mcp_servers: { parent: { command: "never-parent", enabled: !restricted } },
        },
      };
      const parentTurn: CodexTurnStartParams = {
        ...parentPolicy,
        threadId: "parent-thread",
        input: [],
        sandboxPolicy: { type: "externalSandbox", networkAccess: "restricted" },
        effort: "high",
        personality: "none",
        environments: restricted
          ? []
          : [{ environmentId: "exact-parent-environment", cwd: "/workspace" }],
        collaborationMode: {
          mode: "default",
          settings: {
            model: "gpt-5.5",
            reasoning_effort: "high",
            developer_instructions: null,
          },
        },
        additionalContext: {
          parent_context: { kind: "application", value: "Unchanged parent context" },
        },
      };
      const savedParentConfig = structuredClone(parentThread.config);
      recordThreadSettings(client, "parent-thread", parentThread);
      recordCodexTurnForkSettings(client, parentTurn);
      const baseRequest = client.request.getMockImplementation()!;
      client.request.mockImplementation(async (method, requestParams) => {
        if (method === "config/read") {
          expect(requestParams).toMatchObject({ cwd: parentThread.cwd, includeLayers: true });
          return { config: { mcp_servers: { late: { command: "never-executed" } } }, layers: [] };
        }
        if (method === "mcpServerStatus/list") {
          return {
            data: ["parent", "late"].map((name) => ({ name, tools: {}, serverInfo: null })),
          };
        }
        if (method === "thread/fork") {
          if (!isJsonObject(requestParams) || !isJsonObject(requestParams.config)) {
            throw new Error("Expected fork config");
          }
          const config = requestParams.config;
          expect(requestParams).toMatchObject({
            ...parentThread,
            config: expect.objectContaining({
              web_search: "disabled",
              "features.code_mode": false,
              "features.shell_tool": false,
              "features.sleep_tool": false,
              "features.computer_use": false,
              "features.image_generation": false,
              "features.apps": false,
              "features.plugins": false,
              "features.hooks": false,
              "orchestrator.mcp.enabled": false,
            }),
            ephemeral: true,
            excludeTurns: true,
            threadId: "parent-thread",
          });
          expect(requestParams).not.toHaveProperty("dynamicTools");
          expect(config.mcp_servers).toMatchObject({
            parent: { enabled: false },
            late: { enabled: false },
          });
          expect(config["features.custom_parent_feature"]).toEqual(
            parentThread.config?.["features.custom_parent_feature"],
          );
          expect(config.hooks).toMatchObject({ Stop: [], PreToolUse: [], UserPromptSubmit: [] });
          expect(config.web_search).toBe("disabled");
          expect(parentThread.config?.web_search).toBe(webSearch);
        }
        if (method === "turn/start") {
          expect(requestParams).toEqual({
            ...parentTurn,
            threadId: "side-thread",
            input: [{ type: "text", text: "What changed?", text_elements: [] }],
            environments: [],
          });
        }
        return baseRequest(method, requestParams);
      });
      const run = start();
      try {
        await Promise.race([
          turnStarted.promise,
          run.then(() => {
            throw new Error("Side question finished before starting its turn");
          }),
        ]);
        await expect(
          client.handleRequest({
            id: "denied-dynamic",
            method: "item/tool/call",
            params: {
              ...codexTestTurnIds("side-thread"),
              callId: "tool-1",
              tool: "wiki_status",
              arguments: {},
            },
          }),
        ).resolves.toMatchObject({ success: false });
        expect(toolExecuteMock).not.toHaveBeenCalled();
        client.emit(turnCompleted("side-thread", "turn-1", "Read-only review."));
        await expect(run).resolves.toEqual({ text: "Read-only review." });
        expect(parentThread.config).toEqual(savedParentConfig);
        expect(agentEnd).not.toHaveBeenCalled();
        expect(beforeFinalize).not.toHaveBeenCalled();
        expect(client.request.mock.calls.some(([method]) => method === "thread/inject_items")).toBe(
          false,
        );
      } finally {
        client.emit(turnCompleted("side-thread", "turn-1", "Read-only review."));
        await run.catch(() => undefined);
      }
    },
  );

  it.each([
    {
      requirements: { featureRequirements: { shell_tool: true } },
      error: "required feature shell_tool",
    },
    {
      requirements: { featureRequirements: { sleep_tool: true } },
      error: "required feature sleep_tool",
    },
    { requirements: { featureRequirements: { hooks: true } }, error: "required feature hooks" },
    {
      requirements: { managedHooks: { UserPromptSubmit: [{}] } },
      error: "cannot override managed hooks",
    },
    {
      layers: [
        {
          name: { type: "legacyManagedConfigTomlFromMdm" },
          version: "1",
          config: {},
          disabledReason: null,
        },
      ],
      error: "cannot override config layer legacyManagedConfigTomlFromMdm",
    },
    // Only a policy conflict is a skip; a broken response or failed attestation stays a failure.
    {
      requirements: { featureRequirements: "broken" },
      error: "invalid feature requirements",
      code: undefined,
    },
    { requirements: null, error: "MCP attestation", code: undefined },
  ])("refuses a tool-free fork: $error", async ({ requirements, layers, error, ...expected }) => {
    using fixture = await createDeniedSideQuestion({}, { toolsAllow: [] });
    const { client } = fixture;
    recordThreadSettings(client, "parent-thread", { model: "gpt-5.5", config: {} });
    recordCodexTurnForkSettings(client, {
      threadId: "parent-thread",
      input: [],
      environments: [],
    });
    const baseRequest = client.request.getMockImplementation()!;
    client.request.mockImplementation(async (method, params) =>
      method === "configRequirements/read"
        ? { requirements }
        : method === "config/read" && layers
          ? { config: {}, layers }
          : method === "mcpServerStatus/list"
            ? { data: [{ name: "unexpected", tools: { unsafe: {} }, serverInfo: {} }] }
            : baseRequest(method, params),
    );
    const failure: unknown = await fixture.start().then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(failure).toMatchObject({ message: expect.stringContaining(error) });
    const skipped = !("code" in expected);
    expect((failure as { code?: string }).code).toBe(
      skipped ? "SIDE_QUESTION_UNAVAILABLE" : undefined,
    );
    // Advisor matches this opening to record a skipped review.
    expect(
      (failure as Error).message.startsWith(
        "Codex-native /btw side-question mode is unavailable because the effective tool policy restricts Codex native tools for this session.",
      ),
    ).toBe(skipped);
    const methods = client.request.mock.calls.map(([method]) => method);
    expect(methods).not.toContain("turn/start");
    if (requirements || layers) {
      expect(methods).not.toContain("thread/fork");
    }
  });

  it.each(["initial", "during admission"])("rejects foreign audio history: %s", async (when) => {
    using fixture = await createDeniedSideQuestion();
    const { client, start } = fixture;
    recordThreadSettings(client, "parent-thread", { model: "gpt-5.5" });
    recordCodexTurnForkSettings(client, { threadId: "parent-thread", input: [] });
    const binding = { ...readCodexAppServerBindingMock(), clientId: client.getInstanceId() };
    const marked = { ...binding, nativeAudioPolicyFingerprint: "another-source" };
    readCodexAppServerBindingMock.mockReturnValue(when === "initial" ? marked : binding);
    getSharedCodexAppServerClientMock.mockImplementation(async () => {
      readCodexAppServerBindingMock.mockReturnValue(marked);
      return client;
    });
    await expect(start()).rejects.toMatchObject({
      code: "SIDE_QUESTION_UNAVAILABLE",
      message: expect.stringContaining("cannot reuse audio history"),
      userMessage: expect.stringContaining("Send a normal message first"),
    });
    expect(client.request.mock.calls.some(([method]) => method === "thread/fork")).toBe(false);
  });

  it.each(["settled", "thread-replaced", "client-replaced"])(
    "checks physical parent ownership after admission: %s",
    async (change) => {
      using fixture = await createDeniedSideQuestion();
      const { client, start } = fixture;
      recordThreadSettings(client, "parent-thread", { model: "gpt-5.5" });
      recordCodexTurnForkSettings(client, { threadId: "parent-thread", input: [] });
      const binding = {
        ...readCodexAppServerBindingMock(),
        clientId: client.getInstanceId(),
        updatedAt: "2026-10-01T00:00:00.000Z",
      };
      readCodexAppServerBindingMock.mockReturnValue(binding);
      getSharedCodexAppServerClientMock.mockImplementation(async () => {
        readCodexAppServerBindingMock.mockReturnValue({
          ...binding,
          updatedAt: "2026-10-01T00:00:01.000Z",
          ...(change === "thread-replaced" ? { threadId: "replacement-thread" } : {}),
          ...(change === "client-replaced" ? { clientId: "replacement-client" } : {}),
        });
        return client;
      });
      const run = start();
      if (change === "settled") {
        await expect(run).resolves.toMatchObject({ text: "Side answer." });
      } else {
        await expect(run).rejects.toThrow("Codex side-question binding changed before fork");
        expect(client.request.mock.calls.some(([method]) => method === "thread/fork")).toBe(false);
      }
    },
  );
});
