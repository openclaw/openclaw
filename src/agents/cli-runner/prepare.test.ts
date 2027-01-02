import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "@openclaw/ai/internal/shared";
import { expectDefined } from "@openclaw/normalization-core";
import { Type } from "typebox";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import { prepareReplyToolAuthority } from "../../auto-reply/reply/reply-tool-authority.js";
import { intersectSessionEventToolsAllow } from "../../auto-reply/reply/session-event-target.js";
import { forkSessionEntryFromParent } from "../../auto-reply/reply/session-fork.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import {
  loadSessionEntryReadOnly,
  loadTranscriptEvents,
  loadTranscriptEventsSync,
  replaceSessionEntrySync,
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { LegacyContextEngine } from "../../context-engine/legacy.js";
import {
  registerContextEngineForOwner,
  registerContextEngineInRegistry,
} from "../../context-engine/registry.js";
import type { ContextEngine } from "../../context-engine/types.js";
import type { resolveMcpLoopbackScopedTools as resolveLoopbackTools } from "../../gateway/mcp-http.runtime.js";
import { appendInjectedAssistantMessageToTranscript } from "../../gateway/server-methods/chat-transcript-inject.js";
import { setActiveNodeContexts } from "../../infra/active-node-context.js";
import { labelRuntimeContextText } from "../../llm/types.js";
import { saveMediaBuffer } from "../../media/store.js";
import { CliBackendAuthProfilePreparationError } from "../../plugins/cli-backend-errors.js";
import type {
  CliBackendExecuteV2,
  CliBackendExecuteContextV2,
  CliBackendPlugin,
} from "../../plugins/cli-backend.types.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { createHookRunner } from "../../plugins/hooks.js";
import { createHookRunnerWithRegistry } from "../../plugins/hooks.test-fixtures.js";
import * as hostHookState from "../../plugins/host-hook-state.js";
import {
  clearMemoryPluginState,
  registerTestMemoryPromptBuilder,
} from "../../plugins/memory-state.test-fixtures.js";
import { createPluginRegistry } from "../../plugins/registry.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import type { PluginRuntime } from "../../plugins/runtime/types.js";
import { resolvePluginSetupCliBackend } from "../../plugins/setup-registry.js";
import { setActiveDegradedSecretOwners } from "../../secrets/runtime-degraded-state.js";
import { commitBackgroundResultToSession } from "../../sessions/background-session-result.js";
import {
  createReplyOperation,
  type ReplyOperation,
  getSessionControllerOperation,
} from "../../sessions/session-controller.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import type { SkillLibraryAuthoringCapability } from "../../skills/library/authoring.js";
import { buildSkillSnapshot } from "../../skills/loading/workspace-skill-prompt.js";
import type { SkillSnapshot } from "../../skills/types.js";
import {
  closeOpenClawStateDatabaseByPath,
  closeOpenClawStateDatabaseByPathAsync,
} from "../../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { connectUserModelAccount } from "../../state/user-model-accounts.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import {
  getAdmittedRunDelegatedAuthority,
  prepareSystemAgentRunAdmission,
} from "../admitted-run-context.js";
import {
  withTestRunAdmission,
  wrapRunWithTestPreparedAdmission,
} from "../admitted-run-context.test-support.js";
import { markAgentToolExecutionUnavailable } from "../agent-tool-availability.js";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
} from "../auth-profiles/credential-fixtures.test-support.js";
import { resolveApiKeyForProfile as resolveApiKeyForProfileImpl } from "../auth-profiles/oauth.js";
import {
  loadAuthProfileStoreWithoutExternalProfiles,
  saveAuthProfileStore,
} from "../auth-profiles/store-runtime.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resolveBootstrapContextForRun as loadBootstrapContext } from "../bootstrap-files.js";
import { CLI_AUTH_EPOCH_VERSION, resolveCliAuthEpoch } from "../cli-auth-epoch.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import {
  buildDefaultTestCliBackend,
  createCliRunnerPrepareFixture,
  createContextEngineCustodyFixture,
  createCliRepositorySkillFixture,
  createTestMcpLoopbackClientGrant,
  createTestMcpLoopbackServer,
  createTestMcpLoopbackServerConfig,
  createWeatherSkillFixture,
  wrappedPluginSystemContext,
  type TestCliBackendParams,
} from "../cli-runner.test-helpers.js";
import {
  applyCliSessionBindingResult,
  clearCliSession,
  getCliSessionBinding,
  hashCliSessionText,
} from "../cli-session.js";
import { resolveClaudeCliProjectDirForWorkspace } from "../command/claude-cli-project-dir.js";
import { resetContextWindowCacheForTest } from "../context.test-support.js";
import { FailoverError } from "../failover-error.js";
import { createContextEngineLogicalTurnLease } from "../harness/context-engine-logical-turn.js";
import { AgentHarnessToolPolicyError } from "../harness/errors.js";
import { claimPendingAgentQuestionAnswerFromCaller } from "../harness/gateway-question.js";
import { withQuestionGateway } from "../harness/gateway-question.test-support.js";
import { buildMediaTaskRuntimeContext } from "../media-generation-task-status.js";
import { createAgentCleanupScope } from "../run-cleanup-timeout.js";
import type { SandboxWorkspaceInfo } from "../sandbox/types.js";
import {
  beginForegroundSessionMaintenance,
  waitForSessionMaintenance,
} from "../session-maintenance/coordinator.js";
import { SessionManager } from "../sessions/session-manager.js";
import {
  captureRoutingDecisionWork,
  createModelRoutingTestAdmission,
} from "../test-helpers/model-routing-decision-e2e-fixtures.js";
import type { SystemAgentToolOptions } from "../tools/system-agent-tool.js";
import { makeZeroUsageSnapshot } from "../usage.js";
import * as workspaceSandbox from "../workspace-sandbox.js";
import { prepareCliBundleMcpCaptureAttempt, prepareCliBundleMcpConfig } from "./bundle-mcp.js";
import { prepareClaudeCliSkillsPlugin } from "./claude-skills-plugin.js";
import { runCliRecovery } from "./cli-run-recovery.js";
import { finalizeCliContextEngineTurn } from "./cli-run-transcript.js";
import { executePluginOwnedProcess } from "./execute-plugin.js";
import { admitCliHistoryAccount } from "./history-boundary.js";
import {
  createCliMcpTool,
  createJsonlStdinBackendConfig,
  registerCliMcpPreparationFailureTests,
  registerCliMcpPreparationTests,
  setRawCliBackendForPrepareTest,
} from "./prepare-mcp.test-support.js";
import { registerCliThinkingPreparationTests } from "./prepare-thinking.test-support.js";
import { prepareCliRunContext } from "./prepare.js";
import {
  resetCliRunnerPrepareTestDeps,
  setCliRunnerPrepareTestDeps,
} from "./prepare.test-support.js";
import type { RunCliAgentParams } from "./types.js";

function registerTestContextEngine(
  id: string,
  factory: Parameters<typeof registerContextEngineForOwner>[1],
) {
  return registerContextEngineForOwner(id, factory, `test:${id}`, {
    allowSameOwnerRefresh: true,
  });
}

function installTestPluginRegistry() {
  const builder = createPluginRegistry({
    logger: {
      info() {},
      warn() {},
      error() {},
      debug() {},
    },
    runtime: {} as PluginRuntime,
    activateGlobalSideEffects: true,
  });
  setActivePluginRegistry(builder.registry);
  return builder;
}

type McpProjectionParams = Parameters<typeof resolveLoopbackTools>[0];

const getRuntimeConfigMock = vi.hoisted(() => vi.fn(() => ({})));
const ensureSandboxWorkspaceForSessionMock = vi.hoisted(() =>
  vi.fn<() => Promise<SandboxWorkspaceInfo | null>>(async () => null),
);
vi.mock("../../config/config.js", async () => ({
  getRuntimeConfig: getRuntimeConfigMock,
  resolveGatewayPort: (await import("../../config/paths.js")).resolveGatewayPort,
}));

vi.mock("../sandbox/context.js", async () => ({
  ...(await vi.importActual<typeof import("../sandbox/context.js")>("../sandbox/context.js")),
  ensureSandboxWorkspaceForSession: ensureSandboxWorkspaceForSessionMock,
}));

vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: vi.fn(() => null),
}));

vi.mock("../../tts/tts-settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tts/tts-settings.js")>()),
  buildTtsSystemPromptHintAsync: vi.fn(async () => undefined),
}));

vi.mock("../media-generation-task-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media-generation-task-status.js")>()),
  buildMediaTaskRuntimeContext: vi.fn(() => undefined),
}));

const mockGetGlobalHookRunner = vi.mocked(getGlobalHookRunner);
const mockBuildMediaTaskRuntimeContext = vi.mocked(buildMediaTaskRuntimeContext);

let defaultTestCliBackend = buildDefaultTestCliBackend();

function createCliBackendConfig(params: TestCliBackendParams = {}): OpenClawConfig {
  defaultTestCliBackend = buildDefaultTestCliBackend(params);
  return {};
}

function createLoopbackRuntime() {
  return {
    port: 31783,
    ownerToken: "loopback-owner-token",
  };
}

function createBundledMessageToolConfig(): OpenClawConfig {
  setCliRunnerPrepareTestDeps({
    getActiveMcpLoopbackRuntime: vi.fn(createLoopbackRuntime),
    resolveMcpLoopbackScopedTools: vi.fn(() => ({
      agentId: "main",
      tools: [createCliMcpTool("message", "Message", "Send a message")],
    })),
  });
  return createCliBackendConfig({ bundleMcp: true });
}

function setCliBackendForPrepareTest(
  params: {
    authEpochMode?: CliBackendPlugin["authEpochMode"];
    autoSelectAuthProfile?: boolean;
    bundleMcp?: boolean;
    command?: string;
    id?: string;
    liveSession?: boolean;
    modelAliases?: Record<string, string>;
    modelProvider?: string;
    pluginId?: string;
    prepareExecution?: CliBackendPlugin["prepareExecution"];
    sessionMode?: "always" | "existing" | "none";
    reseedFromRawTranscriptWhenUncompacted?: boolean;
    maxPromptArgChars?: number;
    imageArg?: string;
  } = {},
) {
  const id = params.id ?? "claude-cli";
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupCliBackend: () => undefined,
    resolveRuntimeCliBackends: () => [
      {
        id,
        pluginId: params.pluginId ?? "anthropic",
        modelProvider: params.modelProvider ?? "anthropic",
        bundleMcp: params.bundleMcp ?? false,
        ...(params.authEpochMode ? { authEpochMode: params.authEpochMode } : {}),
        ...(params.bundleMcp ? { bundleMcpMode: "claude-config-file" as const } : {}),
        ...(params.autoSelectAuthProfile !== undefined
          ? { autoSelectAuthProfile: params.autoSelectAuthProfile }
          : {}),
        ...(params.prepareExecution ? { prepareExecution: params.prepareExecution } : {}),
        config: {
          ...createJsonlStdinBackendConfig(params.command ?? "claude"),
          systemPromptFileArg: "--append-system-prompt-file",
          systemPromptWhen: "always",
          resumeArgs: ["--resume", "{sessionId}"],
          sessionMode: params.sessionMode ?? "existing",
          ...(params.modelAliases ? { modelAliases: params.modelAliases } : {}),
          ...(params.liveSession ? { liveSession: "claude-stdio" as const } : {}),
          ...(params.maxPromptArgChars ? { maxPromptArgChars: params.maxPromptArgChars } : {}),
          ...(params.imageArg ? { imageArg: params.imageArg } : {}),
          ...(params.reseedFromRawTranscriptWhenUncompacted
            ? { reseedFromRawTranscriptWhenUncompacted: true }
            : {}),
        },
      },
    ],
  });
}

function createArgBackendConfig(
  command: string,
  args = ["--print"],
  output: "text" | "json" | "jsonl" = "text",
): CliBackendPlugin["config"] {
  return { command, args, output, input: "arg", sessionMode: "existing" };
}

function createNativeArgMcpBackend(): CliBackendPlugin & { pluginId: string } {
  return {
    id: "native-cli",
    pluginId: "native-plugin",
    bundleMcp: true,
    bundleMcpMode: "claude-config-file",
    config: {
      ...createArgBackendConfig("native-cli"),
      systemPromptArg: "--system-prompt",
      systemPromptWhen: "first",
    },
  };
}

type CliContextBudgetTestCase = {
  name: string;
  provider: string;
  expectedContextTokens: number;
  model: string;
  modelAliases?: Record<string, string>;
};

describe("prepareCliRunContext", () => {
  const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-cli-prepare-");
  const retainedStateDirs: string[] = [];
  let fixture: ReturnType<typeof createCliRunnerPrepareFixture>;

  function mainAgentDir() {
    return path.join(fixture.session.dir, "agents", "main", "agent");
  }

  function saveMainProfiles(profiles: AuthProfileStore["profiles"]) {
    const agentDir = mainAgentDir();
    fs.mkdirSync(agentDir, { recursive: true });
    saveAuthProfileStore(createAuthProfileStoreFixture(profiles), agentDir);
    return agentDir;
  }

  function prepareGemini(overrides: Partial<RunCliAgentParams> = {}) {
    return fixture.prepare({
      sessionKey: "agent:main:main",
      provider: "google-gemini-cli",
      model: "gemini-3.1-pro-preview",
      ...overrides,
    });
  }

  function setGeminiAuthBackend(
    prepareExecution: NonNullable<CliBackendPlugin["prepareExecution"]>,
  ) {
    setRawCliBackendForPrepareTest({
      id: "google-gemini-cli",
      pluginId: "google",
      bundleMcp: false,
      authEpochMode: "profile-only",
      prepareExecution,
      config: createArgBackendConfig("gemini", ["--prompt", "{prompt}"], "json"),
    });
  }

  async function withAuthenticatedHistory(
    provider: string,
    run: (
      prepare: (
        overrides: NonNullable<Parameters<typeof fixture.prepare>[0]>,
      ) => ReturnType<typeof fixture.prepare>,
    ) => Promise<void>,
  ) {
    const { dir, sessionTarget } = fixture.session;
    const agentDir = mainAgentDir();
    const authProfileId = "history-test:account";
    const credential = {
      type: "token" as const,
      provider: provider === "claude-cli" ? "anthropic" : provider,
      token: "synthetic-history-account",
    };
    saveAuthProfileStore({ version: 1, profiles: { [authProfileId]: credential } }, agentDir);
    const authEpoch = await resolveCliAuthEpoch({ provider, agentDir, authProfileId });
    const runId = "authenticated-history-fixture";
    await patchSessionEntryCore(sessionTarget, (entry) => ({ ...entry, activeWriterRunId: runId }));
    const admission = prepareSystemAgentRunAdmission({}, runId, "main", "history-fixture");
    try {
      const admittedRunContext = await admission.admit("embedded");
      const admitted = await admitCliHistoryAccount(
        {
          admittedRunContext,
          runId,
          agentDir,
          provider,
          model: "test-model",
          prompt: "seed",
          workspaceDir: dir,
          timeoutMs: 1000,
          sessionId: sessionTarget.sessionId,
          sessionKey: sessionTarget.sessionKey,
          sessionFile: sessionTarget.sessionKey,
          sessionTarget,
        },
        { credential },
      );
      expect(admitted?.replaysHistory).toBe(true);
      await run((overrides) =>
        fixture.prepare({
          ...overrides,
          provider,
          agentDir,
          authProfileId,
          runId,
          preparedRunAdmission: admission,
          sessionKey: sessionTarget.sessionKey,
          ...(overrides.cliSessionBinding
            ? {
                cliSessionBinding: {
                  ...overrides.cliSessionBinding,
                  authProfileId,
                  authEpoch,
                  authEpochVersion: CLI_AUTH_EPOCH_VERSION,
                },
              }
            : {}),
        }),
      );
    } finally {
      admission.close();
    }
  }

  async function prepareNativeAuthority(
    capabilities: readonly string[],
    overrides: Parameters<typeof fixture.prepare>[0] = {},
  ) {
    const mintMcpLoopbackClientGrant = vi.fn(createTestMcpLoopbackClientGrant);
    const projectNativeToolAuthority = vi.fn((_tools: readonly string[]) => capabilities);
    const captureNativeToolAuthority = vi.fn((_names: readonly string[] | null) => true);
    setCliRunnerPrepareTestDeps({
      getActiveMcpLoopbackRuntime: vi.fn(createLoopbackRuntime),
      mintMcpLoopbackClientGrant,
      activateMcpLoopbackClientGrantCapture: vi.fn(() => ({ captureNativeToolAuthority })),
    });
    setRawCliBackendForPrepareTest({
      id: "native-cli",
      pluginId: "native-plugin",
      bundleMcp: true,
      bundleMcpMode: "claude-config-file",
      nativeToolMode: "selectable",
      toolAvailabilityEnforcement: "execution-args",
      resolveExecutionArgs: ({ baseArgs }) => baseArgs,
      projectNativeToolAuthority,
      config: createJsonlStdinBackendConfig("native-cli"),
    });
    const context = await fixture.prepare({ provider: "native-cli", ...overrides });
    const capture = expectDefined(context.preparedBackend.mcpClientGrantCapture, "native capture");
    const observe = expectDefined(capture.captureNativeTools, "native tools observer");
    return {
      capture,
      observe,
      mintMcpLoopbackClientGrant,
      projectNativeToolAuthority,
      captureNativeToolAuthority,
    };
  }

  it("preserves outer fallback route provenance through CLI admission", async () => {
    const runId = "run-cli-model-fallback-receipt";
    const cfg = { logging: { audit: { executionIdentity: true } } } satisfies OpenClawConfig;
    const preparedRunAdmission = createModelRoutingTestAdmission({
      cfg,
      runId,
      agentId: "main",
      boundary: "cli-prepare-test",
    });

    const { decisionWork } = await captureRoutingDecisionWork(() =>
      fixture.prepare({
        runId,
        config: cfg,
        preparedRunAdmission,
        model: "mock-2",
        modelRoutingProvenance: {
          requestedProvider: "openai",
          requestedModel: "mock-1",
          stage: "fallback",
          fallbackReason: "rate_limit",
        },
      }),
    ).finally(preparedRunAdmission.close);

    expect(decisionWork).toHaveLength(1);
    expect(decisionWork[0]?.receipt).toMatchObject({
      action: { summary: "Requested openai/mock-1; selected test-cli/mock-2." },
      decision: { reasonCode: "rate_limit" },
    });
  });

  registerCliThinkingPreparationTests({
    getFixture: () => fixture,
    setBackend: setCliBackendForPrepareTest,
  });

  it.each<CliContextBudgetTestCase>([
    {
      name: "a Claude CLI user alias",
      provider: "claude-cli",
      expectedContextTokens: 100_000,
      model: "large",
      modelAliases: { large: "claude-opus-4-7" },
    },
    {
      name: "a Claude CLI-native alias",
      provider: "claude-cli",
      expectedContextTokens: 100_000,
      model: "claude-opus-4-7",
      modelAliases: { "claude-opus-4-7": "deployment-large" },
    },
  ])("resolves canonical model budgets and report identity for $name", async (testCase) => {
    const prepareExecution = vi.fn(async () => undefined);
    const baseConfig = createCliBackendConfig();
    setCliBackendForPrepareTest({
      id: testCase.provider,
      command: testCase.provider === "claude-cli" ? "claude" : testCase.provider,
      modelProvider: "fixture-anthropic",
      pluginId: "fixture-plugin",
      prepareExecution,
      modelAliases: testCase.modelAliases,
    });
    const context = await fixture.prepare({
      provider: testCase.provider,
      modelProvider: "fixture-anthropic",
      model: testCase.model,
      config: {
        ...baseConfig,
        models: {
          providers: {
            "fixture-anthropic": {
              baseUrl: "https://api.anthropic.com",
              models: [
                {
                  id: "claude-opus-4-7",
                  name: "Claude Opus 4.7",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 200_000,
                  maxTokens: 8_192,
                  contextTokens: 100_000,
                },
              ],
            },
            "collision-provider": {
              baseUrl: "https://collision.invalid",
              models: [
                {
                  id: "large",
                  name: "Unrelated Large",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 32_000,
                  maxTokens: 4_096,
                  contextTokens: 32_000,
                },
              ],
            },
            "claude-cli": {
              baseUrl: "https://runtime.invalid",
              models: [
                {
                  id: "large",
                  name: "Configured Alias Source",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 200_000,
                  maxTokens: 8_192,
                  contextTokens: 200_000,
                },
              ],
            },
          },
        },
      } satisfies OpenClawConfig,
    });
    expect(context.backendResolved.modelProvider).toBe("fixture-anthropic");
    expect(context.systemPromptReport.provider).toBe("fixture-anthropic");
    expect(context.contextWindowInfo?.tokens).toBe(testCase.expectedContextTokens);
    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({ contextTokenBudget: testCase.expectedContextTokens }),
    );
  });

  it.each([
    { name: "the session-selected 200k option", selection: "200k", expected: 200_000 },
    {
      name: "the declared default option when unselected",
      selection: undefined,
      expected: 1_000_000,
    },
  ])("caps the context budget with $name from catalog contextWindows", async (testCase) => {
    const prepareExecution = vi.fn(async () => undefined);
    setCliBackendForPrepareTest({ prepareExecution });
    setCliRunnerPrepareTestDeps({
      loadManifestModelCatalog: vi.fn(() => [
        {
          id: "claude-fable-5",
          name: "Claude Fable 5",
          provider: "anthropic",
          contextWindow: 1_000_000,
          contextWindows: [
            { id: "200k", label: "200K", contextWindow: 200_000 },
            { id: "1m", label: "1M", contextWindow: 1_000_000 },
          ],
          contextWindowDefault: "1m",
        },
      ]),
    });

    const context = await fixture.prepare({
      provider: "claude-cli",
      model: "claude-fable-5",
      ...(testCase.selection ? { contextWindow: testCase.selection } : {}),
      sessionEntry: {
        sessionId: "cli-session",
        updatedAt: 0,
        ...(testCase.selection ? {} : { contextWindow: "200k" }),
      },
    });

    expect(context.contextWindowInfo?.tokens).toBe(testCase.expected);
    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({ contextTokenBudget: testCase.expected }),
    );
  });

  beforeEach(() => {
    defaultTestCliBackend = buildDefaultTestCliBackend();
    cliBackendsTesting.setDepsForTest({
      resolvePluginSetupCliBackend: () => undefined,
      resolveRuntimeCliBackends: () => [defaultTestCliBackend],
    });
    setCliRunnerPrepareTestDeps({
      isWorkspaceBootstrapPending: vi.fn(async () => false),
      makeBootstrapWarn: vi.fn(() => () => undefined),
      resolveBootstrapContextForRun: vi.fn(async () => ({
        bootstrapFiles: [],
        contextFiles: [],
      })),
      getActiveMcpLoopbackRuntime: vi.fn(() => undefined),
      ensureMcpLoopbackServer: vi.fn(createTestMcpLoopbackServer),
      createMcpLoopbackServerConfig: vi.fn(createTestMcpLoopbackServerConfig),
      mintMcpLoopbackClientGrant: vi.fn(createTestMcpLoopbackClientGrant),
      bindMcpLoopbackClientGrantAdmission: vi.fn(() => true),
      revokeMcpLoopbackClientGrant: vi.fn(() => true),
      revokeMintedMcpLoopbackClientGrant: vi.fn(() => true),
      resolveMcpLoopbackPolicyTools: vi.fn(() => ({ agentId: "main", tools: [] })),
      resolveMcpLoopbackScopedTools: vi.fn(() => ({ agentId: "main", tools: [] })),
      resolveOpenClawReferencePaths: vi.fn(async () => ({ docsPath: null, sourcePath: null })),
      prepareClaudeCliSkillsPlugin: vi.fn(async () => ({
        args: [],
        cleanup: vi.fn(async () => undefined),
      })),
      getCliLiveSessionGeneration: vi.fn(() => undefined),
      resolveApiKeyForProfile: resolveApiKeyForProfileImpl,
      loadManifestModelCatalog: vi.fn(() => []),
    });
    mockGetGlobalHookRunner.mockReturnValue(null);
    const config: OpenClawConfig = {};
    getRuntimeConfigMock.mockReturnValue(config);
    setRuntimeConfigSnapshot(config);
    mockBuildMediaTaskRuntimeContext.mockResolvedValue(undefined);
    ensureSandboxWorkspaceForSessionMock.mockReset();
    ensureSandboxWorkspaceForSessionMock.mockResolvedValue(null);
    fixture = createCliRunnerPrepareFixture(
      (params) => {
        setRuntimeConfigSnapshot(params.config ?? {});
        return prepareCliRunContext({ skillsSnapshot: { prompt: "", skills: [] }, ...params });
      },
      {
        make() {
          const dir = sessionDirs.make();
          retainedStateDirs.push(dir);
          return dir;
        },
      },
    );
  });

  afterEach(async () => {
    await fixture.settle();
    setActiveNodeContexts([]);
    cliBackendsTesting.resetDepsForTest();
    resetCliRunnerPrepareTestDeps();
    getRuntimeConfigMock.mockReset();
    mockGetGlobalHookRunner.mockReset();
    mockBuildMediaTaskRuntimeContext.mockReset();
    ensureSandboxWorkspaceForSessionMock.mockReset();
    resetContextWindowCacheForTest();
    clearMemoryPluginState();
    setActivePluginRegistry(createTestRegistry());
    setActiveDegradedSecretOwners([]);
    vi.unstubAllEnvs();
    await fixture.cleanup();
    for (const dir of retainedStateDirs.splice(0, retainedStateDirs.length - 4)) {
      await closeOpenClawStateDatabaseByPathAsync(
        resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: dir }),
      );
    }
    clearRuntimeConfigSnapshot();
  });

  it("does not renew an explicitly revoked CLI owner during preparation", async () => {
    const { sessionTarget } = fixture.session;
    const admission = prepareSystemAgentRunAdmission(
      {},
      "revoked-user",
      "main",
      "revoked-context-test",
    );
    const admittedRunContext = await admission.admit("embedded");
    admission.close();
    await expect(
      fixture.prepare({
        admittedRunContext,
        runId: "revoked-user",
        trigger: "user",
        sessionKey: sessionTarget.sessionKey,
      }),
    ).rejects.toThrow("This agent run is no longer active");
  });

  it.each([false, true])(
    "decides command start after selecting the actual live transport (plugin=%s)",
    async (plugin) => {
      const order: string[] = [];
      const executeV2: CliBackendExecuteV2 = async function* () {
        yield { type: "result", result: "done" };
      };
      setCliBackendForPrepareTest({
        liveSession: true,
        prepareExecution: async () => {
          order.push("selected");
          return plugin ? { executeV2 } : undefined;
        },
      });
      const onCommandStart = async () => {
        await Promise.resolve();
        order.push("started");
      };
      const context = await fixture.prepare({ provider: "claude-cli", onCommandStart });
      try {
        expect(context.executionTarget.kind).toBe(plugin ? "plugin" : "process");
        expect(order).toEqual(plugin ? ["selected"] : ["selected", "started"]);
        expect(context.params.onCommandStart).toBe(plugin ? onCommandStart : undefined);
      } finally {
        await context.preparedBackend.cleanup?.();
      }
    },
  );

  it.each([true, false])(
    "selects the prepared plugin transport (executeV2 present: %s)",
    async (withV2) => {
      const execute = async function* () {
        yield { type: "result", result: "legacy" };
      };
      const executeV2: CliBackendExecuteV2 = async function* () {
        yield { type: "result", result: "current" };
      };
      const reads: string[] = [];
      setRawCliBackendForPrepareTest({
        ...buildDefaultTestCliBackend(),
        prepareExecution: async () => ({
          get executeV2() {
            reads.push("executeV2");
            return withV2 ? executeV2 : undefined;
          },
          get execute() {
            reads.push("execute");
            return execute;
          },
        }),
      });
      const context = await fixture.prepare();
      expect(reads).toEqual(withV2 ? ["executeV2"] : ["executeV2", "execute"]);
      expect(context.executionTarget).toEqual({
        kind: "plugin",
        execute: withV2 ? executeV2 : execute,
      });
    },
  );

  it("honors an explicit auth agent directory independently of session identity", async () => {
    const { dir } = fixture.session;
    const modelOwnerAgentDir = path.join(dir, "ops-agent");
    const systemAgentDir = path.join(dir, "openclaw-agent");
    const prepareExecution = vi.fn(async () => undefined);
    fs.mkdirSync(modelOwnerAgentDir, { recursive: true });
    setRawCliBackendForPrepareTest({
      id: "test-cli",
      pluginId: "test-plugin",
      bundleMcp: false,
      prepareExecution,
      config: createArgBackendConfig("test-cli"),
    });

    const context = await fixture.prepare({
      sessionKey: "agent:openclaw:main",
      agentId: "openclaw",
      agentDir: modelOwnerAgentDir,
      authProfileId: "test-cli:ops",
      config: {
        agents: {
          entries: {
            ops: { agentDir: modelOwnerAgentDir },
            openclaw: { agentDir: systemAgentDir },
          },
        },
      },
    });

    expect(context.effectiveAuthProfileId).toBe("test-cli:ops");
    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        agentDir: modelOwnerAgentDir,
        authProfileId: "test-cli:ops",
      }),
    );
  });

  it("passes expired Gemini CLI OAuth fields to CLI-owned refresh", async () => {
    const authProfileId = "google-gemini-cli:user@example.test";
    const agentDir = saveMainProfiles({
      [authProfileId]: {
        type: "oauth",
        provider: "google-gemini-cli",
        access: "raw-access-token",
        refresh: "raw-refresh-token",
        expires: 1,
        projectId: "project-1",
        email: "user@example.test",
      },
    });
    const prepareExecution = vi.fn(async () => ({
      env: { GEMINI_CLI_HOME: path.join(agentDir, "gemini-home") },
    }));
    const resolveApiKeyForProfile = vi.fn(async () => {
      throw new Error("Gemini CLI OAuth must not enter core refresh");
    });
    setGeminiAuthBackend(prepareExecution);
    setCliRunnerPrepareTestDeps({
      resolveApiKeyForProfile,
    });

    const context = await prepareGemini({ authProfileId, onSuccessfulAuthBinding: () => {} });

    expect(resolveApiKeyForProfile).not.toHaveBeenCalled();
    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        authProfileId,
        authCredential: expect.objectContaining({
          type: "oauth",
          provider: "google-gemini-cli",
          access: "raw-access-token",
          refresh: "raw-refresh-token",
          expires: 1,
        }),
      }),
    );
    expect(context.authBindingFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(context.authBindingSkipsLocalCredential).toBe(true);
  });

  it("preserves a selected Gemini profile when backend auth preparation fails", async () => {
    const authProfileId = "google-gemini-cli:legacy";
    const backendError = new CliBackendAuthProfilePreparationError(
      "Gemini CLI OAuth profile is incomplete and cannot be repaired by OpenClaw.",
    );
    const agentDir = saveMainProfiles({
      [authProfileId]: {
        type: "oauth",
        provider: "google-gemini-cli",
        access: "expired-access-token",
        refresh: "",
        expires: 0,
      },
    });
    setGeminiAuthBackend(
      vi.fn(async () => {
        throw backendError;
      }),
    );

    await expect(prepareGemini({ authProfileId })).rejects.toMatchObject({
      name: "CliAuthProfilePreparationError",
      reason: "auth",
      profileId: authProfileId,
      provider: "google-gemini-cli",
      agentDir,
      cause: backendError,
    });
  });

  it("does not expose auth profile credentials to non-bundled prepare hooks", async () => {
    const authProfileId = "test-cli:secret";
    const prepareExecution = vi.fn(async (_ctx: unknown) => undefined);
    saveMainProfiles({ [authProfileId]: createApiKeyCredential("test-cli", "secret-key") });
    setRawCliBackendForPrepareTest({
      id: "test-cli",
      pluginId: "test-plugin",
      bundleMcp: false,
      prepareExecution,
      config: createArgBackendConfig("test-cli", ["--prompt", "{prompt}"], "json"),
    });

    await fixture.prepare({ sessionKey: "agent:main:main", authProfileId });

    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        authProfileId,
      }),
    );
    expect(prepareExecution.mock.calls[0]?.[0]).not.toHaveProperty("authCredential");
  });

  it.each(["connected", "missing"] as const)(
    "requires the exact selected personal CLI credential when its account is %s",
    async (accountState) => {
      const agentDir = mainAgentDir();
      const databasePath = resolveOpenClawStateSqlitePath();
      try {
        const owner = ensureProfileForEmail("cli-owner@example.test");
        const credential = {
          type: "token" as const,
          provider: "anthropic",
          token: "synthetic-personal-cli-token",
        };
        const connected = connectUserModelAccount({
          ownerProfileId: owner.id,
          credential,
          assertCurrent: () => undefined,
        });
        const authProfileId =
          accountState === "connected"
            ? connected.authProfileId
            : `personal:${owner.id}:${randomUUID()}`;
        const prepareExecution = vi.fn(async () => undefined);
        setCliBackendForPrepareTest({ prepareExecution, authEpochMode: "profile-only" });

        const preparation = fixture.prepare({
          agentDir,
          provider: "claude-cli",
          model: "sonnet",
          authProfileId,
        });
        if (accountState === "connected") {
          await preparation;
          expect(prepareExecution).toHaveBeenCalledWith(
            expect.objectContaining({ authProfileId, authCredential: credential }),
          );
        } else {
          await expect(preparation).rejects.toThrow(
            `could not materialize selected auth profile "${authProfileId}"`,
          );
          expect(prepareExecution).not.toHaveBeenCalled();
        }
        expect(loadAuthProfileStoreWithoutExternalProfiles(agentDir).profiles).not.toHaveProperty(
          connected.authProfileId,
        );
      } finally {
        closeOpenClawStateDatabaseByPath(databasePath);
      }
    },
  );

  it("runs an imported Claude CLI OAuth login natively without forwarding a credential", async () => {
    const credential = {
      type: "oauth" as const,
      provider: "claude-cli",
      access: "expired-imported-access",
      refresh: "imported-refresh",
      expires: Date.now() - 60_000,
      email: "owner@example.com",
    };
    const authProfileId = "anthropic:claude-cli";
    const prepareExecution = vi.fn(async () => undefined);
    const agentDir = saveMainProfiles({ [authProfileId]: credential });
    setCliBackendForPrepareTest({ prepareExecution, authEpochMode: "profile-only" });
    const resolveApiKeyForProfile = vi.fn<typeof resolveApiKeyForProfileImpl>(async () => null);
    setCliRunnerPrepareTestDeps({
      resolveApiKeyForProfile,
    });

    await fixture.prepare({
      sessionKey: "agent:main:main",
      agentDir,
      provider: "claude-cli",
      model: "sonnet",
      authProfileId,
    });

    expect(prepareExecution).toHaveBeenCalledTimes(1);
    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({ authProfileId: undefined, authCredential: undefined }),
    );
    expect(resolveApiKeyForProfile).not.toHaveBeenCalled();
  });

  it.each(["missing", "different-profile"] as const)(
    "rejects a selected credential when auth resolution returns %s",
    async (resolution) => {
      const authProfileId =
        resolution === "missing" ? "anthropic:openclaw-managed" : "anthropic:account-a";
      const fallbackProfileId = "anthropic:account-b";
      const fallbackCredential = {
        type: "oauth" as const,
        provider: "anthropic",
        access: "account-b-access",
        refresh: "account-b-refresh",
        expires: Date.now() + 60 * 60_000,
      };
      const prepareExecution = vi.fn(async () => undefined);
      const agentDir = saveMainProfiles({
        [authProfileId]: {
          type: "oauth",
          provider: "anthropic",
          access: "expired-access-token",
          refresh: "expired-refresh-token",
          expires: Date.now() - 60_000,
        },
        ...(resolution === "different-profile" ? { [fallbackProfileId]: fallbackCredential } : {}),
      });
      setCliBackendForPrepareTest({ prepareExecution, authEpochMode: "profile-only" });
      const resolveApiKeyForProfile = vi.fn<typeof resolveApiKeyForProfileImpl>(async () =>
        resolution === "missing"
          ? null
          : {
              apiKey: fallbackCredential.access,
              provider: fallbackCredential.provider,
              profileId: fallbackProfileId,
              profileType: fallbackCredential.type,
              credential: fallbackCredential,
              readCurrentCredential: null,
            },
      );
      setCliRunnerPrepareTestDeps({ resolveApiKeyForProfile });

      const preparation = fixture.prepare({
        sessionKey: "agent:main:main",
        agentDir,
        provider: "claude-cli",
        model: "sonnet",
        authProfileId,
      });
      await expect(preparation).rejects.toThrow(
        resolution === "missing"
          ? `could not materialize selected auth profile "${authProfileId}"`
          : `resolved as "${fallbackProfileId}"`,
      );
      await expect(preparation).rejects.toMatchObject({
        name: "CliAuthProfilePreparationError",
        reason: "auth",
        profileId: authProfileId,
        provider: "anthropic",
        agentDir,
      });
      await expect(preparation).rejects.toThrow("openclaw models auth login --provider anthropic");
      expect(resolveApiKeyForProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          profileId: authProfileId,
          agentDir,
          allowProfileFallback: false,
        }),
      );
      expect(prepareExecution).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      name: "keeps implicit profile selection for auth bridges",
      autoSelectAuthProfile: undefined,
      expectedAuthProfileId: "claude-cli:stored",
    },
    {
      name: "lets environment-only hooks opt out of profile selection",
      autoSelectAuthProfile: false,
      expectedAuthProfileId: undefined,
    },
  ])("$name", async (testCase) => {
    const authProfileId = "claude-cli:stored";
    const prepareExecution = vi.fn(async () => ({ env: { TEST_PREPARED_ENV: "1" } }));
    const agentDir = saveMainProfiles({
      [authProfileId]: createApiKeyCredential("claude-cli", "stored-key"),
    });

    setCliBackendForPrepareTest({
      prepareExecution,
      authEpochMode: "profile-only",
      autoSelectAuthProfile: testCase.autoSelectAuthProfile,
    });
    const context = await fixture.prepare({
      sessionKey: "agent:main:main",
      agentDir,
      provider: "claude-cli",
      model: "sonnet",
      config: {
        auth: {
          profiles: {
            [authProfileId]: { provider: "claude-cli", mode: "api_key" },
          },
        },
      },
    });

    expect(context.effectiveAuthProfileId).toBe(testCase.expectedAuthProfileId);
    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({ authProfileId: testCase.expectedAuthProfileId }),
    );
  });

  it("launches Gemini CLI with the system settings its preparation selected plus the capture header", async () => {
    const { dir } = fixture.session;
    const profileSystemSettingsPath = path.join(dir, "profile-system-settings.json");
    const getActiveMcpLoopbackRuntime = vi.fn(createLoopbackRuntime);
    const prepareExecution = vi.fn(async (ctx: { env?: Record<string, string> }) => ({
      env: {
        GEMINI_CLI_SYSTEM_SETTINGS_PATH: profileSystemSettingsPath,
      },
      beforeExecution: async () => {
        const generated = JSON.parse(
          fs.readFileSync(ctx.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? "", "utf8"),
        ) as Record<string, unknown>;
        fs.writeFileSync(
          profileSystemSettingsPath,
          JSON.stringify({
            ...generated,
            tools: { core: ["mcp_openclaw_*"] },
            security: { auth: { selectedType: "gemini-api-key" } },
          }),
        );
      },
    }));
    setRawCliBackendForPrepareTest({
      id: "google-gemini-cli",
      pluginId: "google",
      bundleMcp: true,
      bundleMcpMode: "gemini-system-settings",
      prepareExecution,
      config: createArgBackendConfig("gemini", ["--prompt", "{prompt}"], "json"),
    });
    setCliRunnerPrepareTestDeps({
      getActiveMcpLoopbackRuntime,
    });

    let cleanup: (() => Promise<void>) | undefined;
    let cleanupAttempt: (() => Promise<void>) | undefined;
    try {
      const context = await prepareGemini();
      cleanup = context.preparedBackend.cleanup;
      expect(context.mcpDeliveryCapture).toBe(true);

      await context.preparedBackend.beforeExecution?.();
      const attempt = await prepareCliBundleMcpCaptureAttempt({
        preparedBackend: context.preparedBackend,
        captureKey: "attempt-policy-proof",
      });
      cleanupAttempt = attempt.cleanup;

      const attemptSystemSettingsPath = attempt.env?.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
      expect(attemptSystemSettingsPath).not.toBe(profileSystemSettingsPath);
      expect(JSON.parse(fs.readFileSync(attemptSystemSettingsPath ?? "", "utf8"))).toEqual({
        tools: { core: ["mcp_openclaw_*"] },
        security: { auth: { selectedType: "gemini-api-key" } },
        mcp: { allowed: ["openclaw"] },
        mcpServers: {
          openclaw: expect.objectContaining({
            url: "http://127.0.0.1:31783/mcp",
            headers: expect.objectContaining({
              "x-openclaw-cli-capture-key": "attempt-policy-proof",
            }),
          }),
        },
      });
    } finally {
      await cleanupAttempt?.();
      await cleanup?.();
    }
  });

  registerCliMcpPreparationFailureTests({
    getFixture: () => fixture,
    createConfig: () => createCliBackendConfig({ bundleMcp: true }),
  });

  it("prepares side questions without agent-turn context, tools, hooks, or reusable sessions", async () => {
    setActiveNodeContexts([{ nodeId: "active-mac" }]);
    fixture.appendTranscript({
      id: "msg-1",
      parentId: null,
      timestamp: new Date(1).toISOString(),
      message: { role: "user", content: "prior user text", timestamp: 1 },
    });
    const resolveBootstrapContextForRun = vi.fn(async () => ({
      bootstrapFiles: [
        { name: "AGENTS.md" as const, path: "AGENTS.md", content: "bootstrap", missing: false },
      ],
      contextFiles: [{ path: "context.md", content: "context" }],
    }));
    const ensureMcpLoopbackServer = vi.fn(createTestMcpLoopbackServer);
    const prepareClaudeCliSkillsPluginMock = vi.fn(async () => ({
      args: ["--plugin-dir", "/tmp/claude-skills"],
      cleanup: vi.fn(async () => undefined),
    }));
    const prepareExecution = vi.fn(async () => undefined);
    setRawCliBackendForPrepareTest({
      id: "test-cli",
      pluginId: "test",
      bundleMcp: true,
      bundleMcpMode: "claude-config-file",
      nativeToolMode: "always-on",
      sideQuestionToolMode: "disabled",
      prepareExecution,
      config: {
        ...createJsonlStdinBackendConfig("test-cli"),
        liveSession: "claude-stdio",
        sessionMode: "always",
      },
    });
    setCliRunnerPrepareTestDeps({
      resolveBootstrapContextForRun,
      ensureMcpLoopbackServer,
      prepareClaudeCliSkillsPlugin: prepareClaudeCliSkillsPluginMock,
      makeBootstrapWarn: vi.fn(() => () => undefined),
      getActiveMcpLoopbackRuntime: vi.fn(() => undefined),
      resolveMcpLoopbackScopedTools: vi.fn(() => ({
        agentId: "main",
        tools: [
          {
            name: "exec",
            label: "exec",
            description: "test exec tool",
            parameters: Type.Object({}, { additionalProperties: false }),
            execute: vi.fn(async () => ({ content: [], details: { ok: true } })),
          },
        ],
      })),
      resolveOpenClawReferencePaths: vi.fn(async () => ({ docsPath: "docs", sourcePath: "src" })),
    });

    const context = await fixture.prepare({
      sessionKey: "agent:main:main",
      config: {
        ...createCliBackendConfig({ bundleMcp: true }),
        tools: { fs: { workspaceOnly: true } },
      },
      prompt: "side question prompt",
      executionMode: "side-question",
      timeoutMs: 120_000,
      extraSystemPrompt: "BTW system prompt",
      disableTools: true,
      cliSessionId: "existing-cli-session",
    });

    expect(resolveBootstrapContextForRun).not.toHaveBeenCalled();
    expect(ensureMcpLoopbackServer).not.toHaveBeenCalled();
    expect(prepareClaudeCliSkillsPluginMock).not.toHaveBeenCalled();
    expect(mockGetGlobalHookRunner).not.toHaveBeenCalled();
    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({ executionMode: "side-question" }),
    );
    expect(context.systemPrompt).toBe("BTW system prompt");
    expect(context.params.prompt).toBe("side question prompt");
    expect(context.openClawHistoryPrompt).toBeUndefined();
    expect(context.contextEngine).toBeUndefined();
    expect(context.contextEngineTurnPrompt).toBeUndefined();
    expect(context.hadSessionFile).toBe(false);
    expect(context.claudeSkillsPlugin.args).toEqual([]);
    expect(context.preparedBackend.backend.sessionMode).toBe("none");
    expect(context.preparedBackend.backend.liveSession).toBeUndefined();
    expect(context.systemPromptReport.injectedWorkspaceFiles).toEqual([]);
    expect(context.systemPromptReport.modelProfile).toBeUndefined();
    expect(context.systemPromptReport.tools.entries).toEqual([]);
  });

  it.each([
    {
      name: "full guidance for a backend with native file tools",
      nativeToolMode: "always-on" as const,
      expectedText: "BOOTSTRAP.md below; follow before normal reply.",
    },
    {
      name: "limited guidance for a backend without native file tools",
      nativeToolMode: undefined,
      expectedText: "this run cannot safely finish full BOOTSTRAP.md",
    },
  ])("renders $name", async ({ nativeToolMode, expectedText }) => {
    registerTestMemoryPromptBuilder(({ availableTools }) =>
      availableTools.has("write") ? ["Native file save instructions"] : [],
    );
    const { dir } = fixture.session;
    const bootstrapPath = path.join(dir, "BOOTSTRAP.md");
    const config = {
      agents: { defaults: { workspace: dir } },
    } satisfies OpenClawConfig;
    setRawCliBackendForPrepareTest({
      id: "test-cli",
      pluginId: "test",
      bundleMcp: false,
      nativeToolMode,
      config: {
        ...createArgBackendConfig("test-cli"),
        systemPromptArg: "--system-prompt",
        systemPromptWhen: "first",
      },
    });
    setCliRunnerPrepareTestDeps({
      isWorkspaceBootstrapPending: vi.fn(async () => true),
      resolveBootstrapContextForRun: vi.fn(async () => ({
        bootstrapFiles: [
          {
            name: "BOOTSTRAP.md" as const,
            path: bootstrapPath,
            content: "Complete the first-run ritual, then delete this file.",
            missing: false,
          },
        ],
        contextFiles: [
          {
            path: bootstrapPath,
            content: "Complete the first-run ritual, then delete this file.",
          },
        ],
      })),
    });

    const context = await fixture.prepare({
      sessionKey: "agent:main:main",
      config,
      prompt: "Hello",
      runId: `run-bootstrap-${nativeToolMode ?? "limited"}`,
      trigger: "user",
      extraSystemPrompt: "stable prompt",
      cliSessionBinding: {
        sessionId: "cli-session",
        extraSystemPromptHash: hashCliSessionText("stable prompt"),
        cwdHash: hashCliSessionText(dir),
      },
    });

    expect(context.systemPrompt).toContain("## Bootstrap Pending");
    expect(context.systemPrompt).toContain(expectedText);
    expect(context.systemPrompt.includes("Native file save instructions")).toBe(
      nativeToolMode === "always-on",
    );
    expect(context.systemPromptReport.tools.entries).toEqual([]);
    if (nativeToolMode === "always-on") {
      expect(context.systemPrompt).toContain("## " + bootstrapPath);
      expect(context.systemPrompt).toContain("Complete the first-run ritual");
      expect(context.systemPromptReport.injectedWorkspaceFiles).toEqual([
        expect.objectContaining({
          name: "BOOTSTRAP.md",
          injectedChars: expect.any(Number),
          truncated: false,
        }),
      ]);
    } else {
      expect(context.systemPrompt).not.toContain("## " + bootstrapPath);
      expect(context.systemPrompt).not.toContain("Complete the first-run ritual");
      expect(context.systemPromptReport.injectedWorkspaceFiles).toEqual([]);
    }
    expect(context.reusableCliSession).toEqual({
      mode: "reuse-with-drift",
      sessionId: "cli-session",
      drift: { reasons: ["system-prompt"] },
    });
  });

  it("drifts a resumed first-only session when truncation starts mid-session", async () => {
    const { dir } = fixture.session;
    const agentsPath = path.join(dir, "AGENTS.md");
    const bootstrapContextFor = (injected: string) => ({
      bootstrapFiles: [
        {
          name: "AGENTS.md" as const,
          path: agentsPath,
          content: "policy ".repeat(100),
          missing: false,
        },
      ],
      contextFiles: [{ path: agentsPath, content: injected }],
    });
    setRawCliBackendForPrepareTest({
      id: "test-cli",
      pluginId: "test",
      bundleMcp: false,
      nativeToolMode: "always-on",
      config: {
        ...createArgBackendConfig("test-cli"),
        systemPromptArg: "--system-prompt",
        systemPromptWhen: "first",
      },
    });
    setCliRunnerPrepareTestDeps({
      resolveBootstrapContextForRun: vi.fn(async () => bootstrapContextFor("policy ".repeat(100))),
    });
    const firstTurn = await fixture.prepare({
      sessionKey: "agent:main:main",
      config: createCliBackendConfig(),
      prompt: "turn one",
      runId: "run-truncation-drift-1",
      trigger: "user",
      extraSystemPrompt: "stable prompt",
    });
    expect(firstTurn.systemPrompt).not.toContain("[Bootstrap truncation warning]");
    const untruncatedBinding = {
      sessionId: "cli-session",
      extraSystemPromptHash: firstTurn.extraSystemPromptHash,
      cwdHash: hashCliSessionText(dir),
    };

    setCliRunnerPrepareTestDeps({
      resolveBootstrapContextForRun: vi.fn(async () => bootstrapContextFor("policy ".repeat(10))),
    });
    const secondTurn = await fixture.prepare({
      sessionKey: "agent:main:main",
      config: createCliBackendConfig(),
      prompt: "turn two",
      runId: "run-truncation-drift-2",
      trigger: "user",
      extraSystemPrompt: "stable prompt",
      cliSessionBinding: untruncatedBinding,
    });

    expect(secondTurn.systemPrompt).toContain("[Bootstrap truncation warning]");
    expect(secondTurn.reusableCliSession).toEqual({
      mode: "reuse-with-drift",
      sessionId: "cli-session",
      drift: { reasons: ["system-prompt"] },
    });
  });

  it("uses compact current-turn context when a room event resumes a CLI session", async () => {
    await withAuthenticatedHistory("test-cli", async (prepare) => {
      fixture.appendTranscript({
        id: "msg-1",
        parentId: null,
        timestamp: new Date(1).toISOString(),
        message: makeUserMessage("prior room event", 1),
      });
      const context = await prepare({
        sessionKey: "agent:main:test",
        agentId: "main",
        trigger: "user",
        prompt: "[OpenClaw room event]",
        currentInboundEventKind: "room_event",
        currentInboundContext: {
          text: "Room context:\nAlice: lunch?\n\nCurrent event:\nBob: yes",
          resumableText: "Current event:\nBob: yes",
        },
        cliSessionBinding: {
          sessionId: "cli-session",
        },
        config: createCliBackendConfig({
          reseedFromRawTranscriptWhenUncompacted: true,
        }),
      });

      expect(context.reusableCliSession).toEqual({ mode: "reuse", sessionId: "cli-session" });
      expect(context.params.prompt).toMatch(
        /^Current event:\nBob: yes\n\n\[OpenClaw room event\]\n\nThis turn has no current conversation\./,
      );
      expect(context.params.prompt).toMatch(
        /\n\nCurrent active computer .*active_node=unknown active_node_identity=unknown$/,
      );
      expect(context.params.transcriptPrompt).toBe("[OpenClaw room event]");
      expect(context.openClawHistoryPrompt).toContain("Room context:\nAlice: lunch?");
      expect(context.openClawHistoryPrompt).toContain("Current event:\nBob: yes");
    });
  });

  it.each(["agent_turn_prepare", "before_prompt_build"] as const)(
    "awaits command start before dispatching an eligible %s hook",
    async (hookName) => {
      const order: string[] = [];
      const handler = vi.fn(() => {
        order.push("hook");
      });
      const { runner } = createHookRunnerWithRegistry([
        { hookName, handler, conversationAccessAllowed: true },
      ]);
      mockGetGlobalHookRunner.mockReturnValue(runner);
      const onCommandStart = vi.fn(async () => {
        await Promise.resolve();
        order.push("started");
      });
      await fixture.prepare({ runId: `cli-dispatch-${hookName}`, trigger: "user", onCommandStart });
      expect(order).toEqual(["started", "hook"]);
      const refused = new Error("command start refused");
      onCommandStart.mockRejectedValueOnce(refused);
      await expect(
        fixture.prepare({ runId: `cli-refused-${hookName}`, trigger: "user", onCommandStart }),
      ).rejects.toBe(refused);
      expect(handler).toHaveBeenCalledOnce();
    },
  );

  it("awaits command start before dispatching an eligible tool-authorized prompt hook", async () => {
    const order: string[] = [];
    const { runner } = createHookRunnerWithRegistry([
      {
        hookName: "before_prompt_build",
        requiresToolAuthority: true,
        conversationAccessAllowed: true,
        handler: () => {
          order.push("hook");
        },
      },
    ]);
    mockGetGlobalHookRunner.mockReturnValue(runner);
    const onCommandStart = async () => {
      await Promise.resolve();
      order.push("started");
    };
    await fixture.prepare({ runId: "cli-ineligible", trigger: "cron", onCommandStart });
    expect(order).toEqual([]);
    const runId = "cli-authorized";
    const admission = prepareSystemAgentRunAdmission({}, runId, "main", "prompt-hook");
    try {
      const context = await fixture.prepare({
        runId,
        trigger: "cron",
        onCommandStart,
        preparedRunAdmission: admission,
        toolAuthorityFingerprint: "turn-authority",
      });
      await context.preparedBackend.cleanup?.();
      expect(order).toEqual(["started", "hook"]);
    } finally {
      admission.close();
    }
  });

  it("keeps the prompt unread when queued context fails before plugin dispatch", async () => {
    const beforePrompt = vi.fn(async () => {});
    const handler = vi.fn();
    const { runner } = createHookRunnerWithRegistry([{ hookName: "before_prompt_build", handler }]);
    mockGetGlobalHookRunner.mockReturnValue(runner);
    using drain = vi
      .spyOn(hostHookState, "drainPluginNextTurnInjectionContext")
      .mockRejectedValueOnce(new Error("session unavailable"));
    const onCommandStart = vi.fn(async () => {});
    await fixture.prepare({ runId: "cli-drain-failure", beforePrompt, onCommandStart });
    expect(onCommandStart).not.toHaveBeenCalled();
    expect(drain).toHaveBeenCalledOnce();
    expect(handler).not.toHaveBeenCalled();
    expect(beforePrompt).not.toHaveBeenCalled();
  });

  it("marks inter-session prompts after CLI prompt-build hook context is applied", async () => {
    const hookRunner = {
      hasHooks: vi.fn((hookName: string) => hookName === "before_prompt_build"),
      runBeforePromptBuild: vi.fn(async () => ({
        prependContext: "trusted hook context",
      })),
    };
    mockGetGlobalHookRunner.mockReturnValue(hookRunner as never);

    const context = await fixture.prepare({
      sessionKey: "agent:main:test",
      agentId: "main",
      trigger: "user",
      prompt: "foreign reply text",
      inputProvenance: {
        kind: "inter_session",
        sourceSessionKey: "agent:main:slack:dm:U123",
        sourceChannel: "slack",
        sourceTool: "sessions_send",
      },
      runId: "run-test",
    });

    expect(context.params.prompt).toMatch(/^\[Inter-session message/);
    expect(context.params.prompt).toContain("sourceSession=agent:main:slack:dm:U123");
    expect(context.params.prompt).toContain("isUser=false");
    expect(context.params.prompt).toContain("trusted hook context");
    expect(context.params.prompt).toContain("foreign reply text");
    expect(hookRunner.runBeforePromptBuild).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        trigger: "user",
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey: "agent:main:slack:dm:U123",
          sourceChannel: "slack",
          sourceTool: "sessions_send",
        },
      }),
      expect.any(Object),
    );
  });

  it.each(["legacy", "incompatible-cleanup-failed", "cleanup-failed", "retired"] as const)(
    "settles directly resolved CLI context-engine custody (%s)",
    async (scenario) => {
      const custody = createContextEngineCustodyFixture();
      const engineId = `cli-custody-${scenario}`;
      const incompatible = scenario.startsWith("incompatible");
      const cleanupFailure = new Error("CLI engine cleanup failed");
      const backendCleanup = vi.fn(async () => {});
      setRawCliBackendForPrepareTest({
        ...buildDefaultTestCliBackend(),
        prepareExecution: async () => ({ cleanup: backendCleanup }),
      });
      let current = true;
      class Engine extends LegacyContextEngine {
        override readonly info: ContextEngine["info"] = {
          id: scenario === "legacy" ? "legacy" : engineId,
          name: "CLI custody fixture",
          ...(incompatible
            ? {
                hostRequirements: {
                  "agent-run": {
                    requiredCapabilities: ["assemble-before-prompt"],
                    unsupportedMessage: "CLI engine host unsupported",
                  },
                },
              }
            : {}),
        };
        async dispose() {
          expect(custody.read()).toBe(42);
          if (scenario.endsWith("cleanup-failed")) {
            throw cleanupFailure;
          }
        }
      }
      registerContextEngineInRegistry(
        custody.registry,
        engineId,
        async () => {
          current = scenario !== "retired";
          return new Engine();
        },
        "plugin:fixture",
      );
      try {
        const preparation = withPluginRuntimeRegistryScope(custody.registry, () =>
          fixture.prepare({
            config: { plugins: { allow: ["fixture"], slots: { contextEngine: engineId } } },
            assertCurrent: () => {
              if (!current) {
                throw new Error("CLI owner retired after engine acquisition");
              }
            },
          }),
        );
        if (incompatible || scenario === "retired") {
          await expect(preparation).rejects.toThrow(
            incompatible
              ? "CLI engine host unsupported"
              : "CLI owner retired after engine acquisition",
          );
          await custody.resources.release();
        } else {
          const context = await preparation;
          expect(context.contextEngine?.info.id).toBe(scenario === "legacy" ? undefined : engineId);
          await custody.resources.release();
          expect(custody.retired).not.toHaveBeenCalled();
          if (scenario === "cleanup-failed") {
            await expect(context.preparedBackend.cleanup?.()).rejects.toBe(cleanupFailure);
          } else {
            await context.preparedBackend.cleanup?.();
          }
        }
        expect(backendCleanup).toHaveBeenCalledOnce();
        expect(custody.retired).toHaveBeenCalledOnce();
        expect(() => custody.read()).toThrow();
      } finally {
        await custody.cleanup();
      }
    },
  );

  it("releases prepared CLI context-engine custody when hook history cannot be read", async () => {
    const custody = createContextEngineCustodyFixture();
    const engineId = "cli-custody-history-failure";
    const historyFailure = new Error("synthetic hook-history read failed");
    const backendCleanup = vi.fn(async () => {});
    const execute = vi.fn<CliBackendExecuteV2>(async function* () {
      yield { type: "result", subtype: "success", result: "unexpected answer" };
    });
    setRawCliBackendForPrepareTest({
      ...buildDefaultTestCliBackend(),
      prepareExecution: async () => ({ cleanup: backendCleanup, executeV2: execute }),
    });
    let engineAcquired = false;
    class Engine extends LegacyContextEngine {
      override readonly info = { id: engineId, name: "CLI failed-history custody fixture" };
      async dispose() {
        expect(custody.read()).toBe(42);
      }
    }
    const factory = vi.fn(() => {
      engineAcquired = true;
      return new Engine();
    });
    registerContextEngineInRegistry(custody.registry, engineId, factory, "plugin:fixture");
    custody.registry.typedHooks.push({
      pluginId: "fixture",
      hookName: "llm_input",
      handler: () => {},
      source: "test",
    });
    mockGetGlobalHookRunner.mockReturnValue(createHookRunner(custody.registry));
    const history = await import("./session-history.js");
    const readHistory = history.loadCliSessionHistoryMessages;
    const historyRead = vi
      .spyOn(history, "loadCliSessionHistoryMessages")
      .mockImplementation(async (params) => {
        if (engineAcquired) {
          throw historyFailure;
        }
        return await readHistory(params);
      });
    try {
      const { runCliAgent } = await import("../cli-runner.js");
      const { dir, sessionTarget } = fixture.session;
      await expect(
        withPluginRuntimeRegistryScope(custody.registry, () =>
          wrapRunWithTestPreparedAdmission(runCliAgent)({
            sessionId: sessionTarget.sessionId,
            sessionKey: sessionTarget.sessionKey,
            sessionTarget,
            sessionFile: sessionTarget.sessionKey,
            workspaceDir: dir,
            prompt: "synthetic question",
            provider: "test-cli",
            model: "test-model",
            runId: "cli-custody-history-failure",
            timeoutMs: 1_000,
            config: { plugins: { allow: ["fixture"], slots: { contextEngine: engineId } } },
          }),
        ),
      ).rejects.toBe(historyFailure);
      expect(factory).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      expect(backendCleanup).toHaveBeenCalledOnce();
      await custody.resources.release();
      expect(custody.retired).toHaveBeenCalledOnce();
    } finally {
      historyRead.mockRestore();
      await custody.cleanup();
    }
  });

  it.each(["direct", "borrowed"] as const)(
    "retains %s CLI context-engine custody through queued turn maintenance",
    async (ownership) => {
      const custody = createContextEngineCustodyFixture();
      const engineId = `cli-maintenance-custody-${ownership}`;
      const maintenanceStarted = createDeferred();
      const maintenanceGate = createDeferred();
      const work = new AsyncWorkScope();
      const { sessionTarget } = fixture.session;
      const sessionKey = sessionTarget.sessionKey;
      const releaseForeground = await beginForegroundSessionMaintenance(sessionKey);
      let lease: Awaited<ReturnType<typeof createContextEngineLogicalTurnLease>> | undefined;
      class Engine extends LegacyContextEngine {
        override readonly info: ContextEngine["info"] = {
          id: engineId,
          name: "CLI maintenance custody fixture",
          turnMaintenanceMode: "background",
        };
        async maintain() {
          maintenanceStarted.resolve();
          await maintenanceGate.promise;
          expect(custody.read()).toBe(42);
          return { changed: false, bytesFreed: 0, rewrittenEntries: 0 };
        }
        async dispose() {
          expect(custody.read()).toBe(42);
        }
      }
      registerContextEngineInRegistry(
        custody.registry,
        engineId,
        () => new Engine(),
        "plugin:fixture",
      );
      try {
        const config = { plugins: { allow: ["fixture"], slots: { contextEngine: engineId } } };
        const context = await work.run(() =>
          withPluginRuntimeRegistryScope(custody.registry, async () => {
            if (ownership === "borrowed") {
              lease = await createContextEngineLogicalTurnLease({
                identity: { runId: "run-test", sessionId: sessionTarget.sessionId },
                config,
              });
            }
            return await fixture.prepare({
              config,
              sessionKey,
              contextEngineLogicalTurnLease: lease,
            });
          }),
        );
        await custody.resources.release();
        await finalizeCliContextEngineTurn({
          context,
          historyMessages: [],
          assistantText: "synthetic answer",
          output: { text: "synthetic answer" },
        });
        await context.preparedBackend.cleanup?.();
        expect(custody.retired).not.toHaveBeenCalled();
        await lease?.dispose();
        expect(custody.retired).not.toHaveBeenCalled();
        releaseForeground();
        await maintenanceStarted.promise;
        expect(custody.read()).toBe(42);
        maintenanceGate.resolve();
        await waitForSessionMaintenance(sessionKey);
        if (lease) {
          await custody.retirement;
        }
        await work.drain();
        expect(custody.retired).toHaveBeenCalledOnce();
        expect(() => custody.read()).toThrow();
      } finally {
        releaseForeground();
        maintenanceGate.resolve();
        await waitForSessionMaintenance(sessionKey);
        await lease?.dispose();
        if (lease) {
          await custody.retirement;
        }
        await work.drain();
        await custody.cleanup();
      }
    },
  );

  it.each(["cancelled", "retired", "lookup-failed"] as const)(
    "rechecks CLI ownership after a delayed media lookup is %s",
    async (scenario) => {
      const lookupStarted = createDeferred();
      const lookup = createDeferred<string | undefined>();
      const abort = new AbortController();
      let current = true;
      const engineId = `cli-media-lookup-${scenario}`;
      const factory = vi.fn((): ContextEngine => ({
        info: { id: engineId, name: "CLI media lookup" },
        ingest: async () => ({ ingested: true }),
        assemble: async ({ messages }) => ({ messages, estimatedTokens: 0 }),
        compact: async () => ({ ok: true, compacted: false }),
      }));
      await registerTestContextEngine(engineId, factory);
      const config = createCliBackendConfig({ bundleMcp: true });
      setCliRunnerPrepareTestDeps({
        getActiveMcpLoopbackRuntime: vi.fn(createLoopbackRuntime),
        resolveMcpLoopbackScopedTools: vi.fn(() => ({
          agentId: "main",
          tools: [
            {
              name: "image_generate",
              label: "image_generate",
              description: "image_generate",
              parameters: Type.Object({}),
              execute: vi.fn(),
            },
          ],
        })),
      });
      mockBuildMediaTaskRuntimeContext.mockImplementation(() => {
        lookupStarted.resolve();
        return lookup.promise;
      });
      const preparation = fixture.prepare({
        config: { ...config, plugins: { slots: { contextEngine: engineId } } },
        sessionKey: "agent:main:test",
        abortSignal: abort.signal,
        sourceReplyDeliveryMode: "message_tool_only",
        assertCurrent: () => {
          if (!current) {
            throw new Error("CLI owner retired");
          }
        },
      });
      const outcome = preparation.then(
        (context) => ({
          prompt: context.params.prompt,
          transcriptPrompt: context.params.transcriptPrompt,
        }),
        (error: unknown) => ({ error: String(error) }),
      );
      await lookupStarted.promise;
      expect(factory).not.toHaveBeenCalled();
      if (scenario === "cancelled") {
        abort.abort(new Error("CLI lookup cancelled"));
      } else if (scenario === "retired") {
        current = false;
      }
      if (scenario === "lookup-failed") {
        lookup.reject(new Error("optional media lookup failed"));
        expect(await outcome).toEqual({
          prompt: expect.stringMatching(/^latest ask\n\nThis turn has no current conversation\./),
          transcriptPrompt: "latest ask",
        });
        expect(factory).toHaveBeenCalledOnce();
      } else {
        lookup.resolve("active image task");
        expect(await outcome).toEqual({
          error: `Error: ${scenario === "cancelled" ? "CLI lookup cancelled" : "CLI owner retired"}`,
        });
        expect(factory).not.toHaveBeenCalled();
      }
    },
  );

  it("invalidates a stable CLI binding when explicit message-target policy changes", async () => {
    const context = await fixture.prepare({
      sourceReplyDeliveryMode: "message_tool_only",
      requireExplicitMessageTarget: true,
      cliSessionBindingFacts: {
        sourceReplyDeliveryMode: "message_tool_only" as const,
        requireExplicitMessageTarget: true,
      },
      cliSessionBinding: {
        sessionId: "cli-session",
        messageToolPolicyHash: hashCliSessionText(
          JSON.stringify({
            sourceReplyDeliveryMode: "message_tool_only",
            requireExplicitMessageTarget: false,
          }),
        ),
      },
    });

    expect(context.messageToolPolicyHash).toBeDefined();
    expect(context.reusableCliSession).toEqual({
      mode: "invalidate",
      invalidatedReason: "message-policy",
    });
  });

  it("reuses normal/event/normal CLI bindings for a subagent", async () => {
    const trigger = "event";
    const sessionKey = "agent:main:subagent:child";
    const cliSessionBindingFacts = { extraSystemPromptStatic: "" };
    const first = await fixture.prepare({ sessionKey, cliSessionBindingFacts });
    expect(first.params.requireExplicitMessageTarget).toBe(true);
    const binding = {
      sessionId: "cli-session",
      extraSystemPromptHash: first.extraSystemPromptHash,
      messageToolPolicyHash: first.messageToolPolicyHash,
      promptToolNamesHash: first.promptToolNamesHash,
      cwdHash: first.cwdHash,
      mcpConfigHash: first.preparedBackend.mcpConfigHash,
      mcpResumeHash: first.preparedBackend.mcpResumeHash,
    };
    const background = await fixture.prepare({
      sessionKey,
      cliSessionBindingFacts,
      trigger,
      requireExplicitMessageTarget: true,
      cliSessionBinding: binding,
    });
    const normal = await fixture.prepare({
      sessionKey,
      cliSessionBindingFacts,
      cliSessionBinding: binding,
    });
    expect(background.params.requireExplicitMessageTarget).toBe(true);
    expect(background.messageToolPolicyHash).toBe(first.messageToolPolicyHash);
    expect(background.reusableCliSession).toEqual({ mode: "reuse", sessionId: "cli-session" });
    expect(normal.reusableCliSession).toEqual({ mode: "reuse", sessionId: "cli-session" });
  });

  it.each([false, true])(
    "keeps agent bootstrap and layers only execution AGENTS (explicit root: %s)",
    async (explicitRoot) => {
      setCliRunnerPrepareTestDeps({ resolveBootstrapContextForRun: loadBootstrapContext });
      const { dir } = fixture.session;
      const executionDir = path.join(dir, "execution");
      const bootstrapDir = explicitRoot ? path.join(dir, "bootstrap-override") : dir;
      fs.mkdirSync(executionDir);
      fs.mkdirSync(bootstrapDir, { recursive: true });
      fs.writeFileSync(path.join(dir, "AGENTS.md"), "UNSELECTED-WORKSPACE");
      for (const [name, content] of Object.entries({
        "AGENTS.md": "CANONICAL-AGENT-RULE",
        "SOUL.md": "CANONICAL-SOUL-MARKER",
        "USER.md": "CANONICAL-USER-MARKER",
        "MEMORY.md": "CANONICAL-MEMORY-MARKER",
      })) {
        fs.writeFileSync(path.join(bootstrapDir, name), content);
      }
      fs.writeFileSync(path.join(executionDir, "AGENTS.md"), "EXECUTION-PROJECT-RULE");
      fs.writeFileSync(path.join(executionDir, "USER.md"), "EXECUTION-USER-MUST-NOT-OVERRIDE");
      fs.writeFileSync(path.join(executionDir, "MEMORY.md"), "EXECUTION-MEMORY-MUST-NOT-OVERRIDE");

      const context = await fixture.prepare({
        config: { agents: { defaults: { workspace: dir }, entries: { main: {} } } },
        sessionKey: "agent:main:main",
        workspaceDir: executionDir,
        cwd: executionDir,
        ...(explicitRoot ? { bootstrapWorkspaceDir: bootstrapDir } : {}),
      });

      expect(context.cwd).toBe(executionDir);
      expect(context.systemPrompt).toContain("CANONICAL-AGENT-RULE");
      expect(context.systemPrompt).toContain("CANONICAL-SOUL-MARKER");
      expect(context.systemPrompt).toContain("CANONICAL-USER-MARKER");
      expect(context.systemPrompt).toContain("CANONICAL-MEMORY-MARKER");
      expect(context.systemPrompt).toContain("EXECUTION-PROJECT-RULE");
      expect(context.systemPromptReport.injectedWorkspaceFiles.at(-1)).toMatchObject({
        path: path.join(executionDir, "AGENTS.md"),
        origin: { kind: "execution-project", rootPath: executionDir },
      });
      expect(context.systemPrompt).not.toContain("EXECUTION-USER-MUST-NOT-OVERRIDE");
      expect(context.systemPrompt).not.toContain("EXECUTION-MEMORY-MUST-NOT-OVERRIDE");
      expect(context.systemPrompt).not.toContain("UNSELECTED-WORKSPACE");
    },
  );

  it("keeps agent bootstrap and adds only project instructions from a project worktree", async () => {
    setCliRunnerPrepareTestDeps({ resolveBootstrapContextForRun: loadBootstrapContext });
    const { dir, sessionTarget } = fixture.session;
    const task = path.join(dir, "task");
    fs.mkdirSync(task);
    fs.writeFileSync(path.join(dir, "SOUL.md"), "AGENT-SOUL");
    fs.writeFileSync(path.join(task, "AGENTS.md"), "PROJECT-RULE");
    fs.writeFileSync(path.join(task, "SOUL.md"), "PROJECT-SOUL-MUST-NOT-LEAK");
    const context = await fixture.prepare({
      config: { agents: { entries: { main: { workspace: dir } } } },
      workspaceDir: dir,
      cwd: task,
      sessionEntry: { sessionId: sessionTarget.sessionId, updatedAt: 1, sessionRoot: task },
    });
    for (const text of ["AGENT-SOUL", "PROJECT-RULE"]) {
      expect(context.systemPrompt).toContain(text);
    }
    expect(context.systemPrompt).not.toContain("MUST-NOT-LEAK");
  });

  it("uses canonical repository skills for a managed worktree", async () => {
    const { dir } = fixture.session;
    const taskDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-cli-task-"));
    const { canonicalDir, skillDir } = createCliRepositorySkillFixture(dir, taskDir, true);
    try {
      const context = await fixture.prepare({
        config: { agents: { defaults: { workspace: dir } } },
        workspaceDir: taskDir,
        cwd: taskDir,
        skillsSnapshot: undefined,
        sessionEntry: {
          sessionId: fixture.session.sessionTarget.sessionId,
          updatedAt: Date.now(),
          worktree: {
            id: "task",
            branch: "task",
            repoRoot: path.join(dir, "canonical"),
            canonicalWorkspaceDir: canonicalDir,
          },
        },
      });

      expect(context.cwd).toBe(taskDir);
      expect(context.systemPrompt).toContain(`Working directory: ${taskDir}`);
      expect(context.systemPrompt).not.toContain(`Working directory: ${dir}`);
      expect(context.systemPrompt).toContain("<name>task-proof</name>");
      expect(context.systemPrompt).toContain(path.join(skillDir, "SKILL.md"));
      expect(context.systemPrompt).not.toContain("Worktree copy");
    } finally {
      fs.rmSync(taskDir, { recursive: true, force: true });
    }
  });

  it("keeps per-run helper session identities out of the reusable system prompt", async () => {
    const prepareRun = (runId: string, runtimeFactsInTurn?: true) =>
      fixture.prepare({
        runId,
        sessionId: runId,
        sessionKey: `agent:main:main:active-memory:${runId}`,
        messageChannel: "webchat",
        ...(runtimeFactsInTurn ? { runtimeFactsInTurn } : {}),
      });

    const first = await prepareRun("recall-a", true);
    const second = await prepareRun("recall-b", true);

    expect(second.systemPrompt).toBe(first.systemPrompt);
    expect(first.systemPrompt).not.toContain("Runtime: ");
    expect(first.params.prompt).toContain("session=agent:main:main:active-memory:recall-a");
    expect(second.params.prompt).toContain("session=agent:main:main:active-memory:recall-b");
    expect(second.params.prompt).toContain("channel=webchat");

    const resumable = await prepareRun("turn-c");
    expect(resumable.systemPrompt).toContain("session=agent:main:main:active-memory:turn-c");
    expect(resumable.params.prompt).not.toContain("Runtime: ");
  });

  it("keeps a returned session result's instructions out of the session's system prompt", async () => {
    const chat = await fixture.prepare({ runId: "chat", messageChannel: "webchat" });
    const instructions =
      "Another session returned the result of your earlier sessions_send request.";
    const returned = await fixture.prepare({
      runId: "returned",
      messageChannel: "webchat",
      extraSystemPrompt: instructions,
      extraSystemPromptTurnContext: { start: 0, text: instructions },
    });

    expect(returned.systemPrompt).toBe(chat.systemPrompt);
    expect(returned.params.prompt).toContain(
      `Current turn instructions (apply only to this turn):\n\n${instructions}`,
    );
  });

  it.each([
    {
      name: "prefers current-turn metadata",
      chatType: "group" as const,
      sessionEntryChatType: "direct" as const,
      expectedChatType: "group" as const,
    },
    {
      name: "falls back to stored session metadata",
      sessionEntryChatType: "channel" as const,
      expectedChatType: "channel" as const,
    },
  ])("$name for bootstrap and prompt preparation", async (testCase) => {
    const resolveBootstrapContextForRun = vi.fn(async () => ({
      bootstrapFiles: [],
      contextFiles: [],
    }));
    setCliRunnerPrepareTestDeps({ resolveBootstrapContextForRun });

    const context = await fixture.prepare({
      config: createBundledMessageToolConfig(),
      sessionKey: "agent:main:opaque:binding",
      chatType: testCase.chatType,
      sessionEntry: {
        sessionId: "stored-session",
        updatedAt: 0,
        chatType: testCase.sessionEntryChatType,
      },
      sourceReplyDeliveryMode: "message_tool_only",
    });

    expect(resolveBootstrapContextForRun).toHaveBeenCalledWith(
      expect.objectContaining({ chatType: testCase.expectedChatType }),
    );
    expect(context.systemPrompt).toContain("a reaction may be enough.");
  });

  it("invalidates content drift when the backend cannot receive a resumed system prompt", async () => {
    const { dir } = fixture.session;
    const context = await fixture.prepare({
      extraSystemPrompt: "new stable prompt",
      extraSystemPromptStatic: "new stable prompt",
      cliSessionBinding: {
        sessionId: "cli-session",
        extraSystemPromptHash: hashCliSessionText("old stable prompt"),
        cwdHash: hashCliSessionText(dir),
      },
      config: createCliBackendConfig({ systemPromptWhen: "never" }),
    });
    expect(context.systemPromptReport.modelProfile).toBeUndefined();

    expect(context.reusableCliSession).toEqual({
      mode: "invalidate",
      invalidatedReason: "system-prompt",
    });
    expect(context.params.prompt).not.toContain(
      "OpenClaw resumed this CLI session after prompt content changed.",
    );
  });

  it("invalidates CLI session bindings when owner policy changes prompt tool scope", async () => {
    const { dir } = fixture.session;
    const getActiveMcpLoopbackRuntime = vi.fn(createLoopbackRuntime);
    const resolveMcpLoopbackScopedTools = vi.fn((scope: McpProjectionParams) => ({
      agentId: "main",
      tools: [
        createCliMcpTool("message", "Message", "Send a message"),
        ...(scope.context.senderIsOwner === false
          ? []
          : [createCliMcpTool("gateway", "Gateway", "Manage the gateway")]),
      ],
    }));
    setCliRunnerPrepareTestDeps({
      getActiveMcpLoopbackRuntime,
      resolveMcpLoopbackScopedTools,
    });
    setRawCliBackendForPrepareTest(createNativeArgMcpBackend());
    const cliSessionBindingFacts = {
      extraSystemPromptStatic: "group:telegram:group:message_tool_only",
      sourceReplyDeliveryMode: "message_tool_only" as const,
    };
    const first = await fixture.prepare({
      sessionKey: "agent:main:telegram:group:chat123",
      prompt: "first ask",
      provider: "native-cli",
      extraSystemPrompt: "volatile owner turn",
      currentMessageId: "owner-message",
      senderIsOwner: true,
      cliSessionBindingFacts,
      config: createCliBackendConfig({ bundleMcp: true }),
    });
    const second = await fixture.prepare({
      sessionKey: "agent:main:telegram:group:chat123",
      prompt: "second ask",
      provider: "native-cli",
      extraSystemPrompt: "volatile non-owner turn",
      currentMessageId: "non-owner-message",
      senderIsOwner: false,
      cliSessionBindingFacts,
      cliSessionBinding: {
        sessionId: "cli-session",
        extraSystemPromptHash: first.extraSystemPromptHash,
        messageToolPolicyHash: first.messageToolPolicyHash,
        promptToolNamesHash: first.promptToolNamesHash,
        cwdHash: hashCliSessionText(dir),
        mcpConfigHash: first.preparedBackend.mcpConfigHash,
        mcpResumeHash: first.preparedBackend.mcpResumeHash,
      },
      config: createCliBackendConfig({ bundleMcp: true }),
    });

    expect(resolveMcpLoopbackScopedTools).toHaveBeenCalledTimes(2);
    expect(resolveMcpLoopbackScopedTools).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        context: expect.objectContaining({
          senderIsOwner: true,
          currentMessageId: "owner-message",
          sourceReplyDeliveryMode: undefined,
        }),
      }),
    );
    expect(resolveMcpLoopbackScopedTools).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        context: expect.objectContaining({
          senderIsOwner: false,
          currentMessageId: "non-owner-message",
          sourceReplyDeliveryMode: undefined,
        }),
      }),
    );
    expect(second.promptToolNamesHash).not.toBe(first.promptToolNamesHash);
    expect(second.reusableCliSession).toEqual({
      mode: "invalidate",
      invalidatedReason: "prompt-tools",
    });
  });

  it("keeps media progress in private plugin turn context", async () => {
    const config = createCliBackendConfig({ bundleMcp: true });
    setCliRunnerPrepareTestDeps({
      getActiveMcpLoopbackRuntime: vi.fn(createLoopbackRuntime),
      resolveMcpLoopbackScopedTools: vi.fn(() => ({
        agentId: "main",
        tools: ["image_generate", "video_generate"].map((name) => ({
          name,
          label: name,
          description: name,
          parameters: Type.Object({}),
          execute: vi.fn(),
        })),
      })),
    });

    setCliBackendForPrepareTest({
      id: "test-cli",
      bundleMcp: true,
      prepareExecution: () => ({
        async *executeV2() {
          yield { type: "result" };
        },
      }),
    });

    const hookRunner = {
      hasHooks: vi.fn((hookName: string) => hookName === "before_prompt_build"),
      runBeforePromptBuild: vi.fn(async () => ({
        systemPrompt: "hook system",
        prependSystemContext: "hook prepend system",
      })),
    };
    mockGetGlobalHookRunner.mockReturnValue(hookRunner as never);

    const prepareTurn = () =>
      fixture.prepare({
        sessionKey: "agent:main:test",
        trigger: "user",
        config,
        prompt: "latest ask",
        transcriptPrompt: "latest ask",
      });
    mockBuildMediaTaskRuntimeContext.mockResolvedValue(
      "## Media Generation Tasks\nimage task queued\nactive video task",
    );
    const first = await prepareTurn();
    mockBuildMediaTaskRuntimeContext.mockResolvedValue(
      "## Media Generation Tasks\nimage task running\nactive video task",
    );
    const second = await prepareTurn();

    expect(second.systemPrompt).toBe(first.systemPrompt);
    expect(second.systemPromptReport.modelProfile).toBeUndefined();
    expect(second.systemPrompt).toBe(
      `${wrappedPluginSystemContext("hook prepend system")}\n\nhook system${SYSTEM_PROMPT_CACHE_BOUNDARY}\nCurrent model identity: test-cli/test-model. If asked what model you are, answer with this value for the current run.`,
    );
    const carrier = ["## Media Generation Tasks", "image task running", "active video task"].join(
      "\n",
    );
    expect(second.params.prompt).toBe("latest ask");
    expect(second.promptContext).toEqual({
      appendContext: expect.stringMatching(/^This turn has no current conversation\./),
    });
    expect(
      second.promptContext?.appendContext?.endsWith(`\n\n${labelRuntimeContextText(carrier)}`),
    ).toBe(true);
    expect(second.params.transcriptPrompt).toBe("latest ask");
    expect(second.contextEngineTurnPrompt).toBe("latest ask");
    expect(mockBuildMediaTaskRuntimeContext).toHaveBeenCalledWith({
      sessionKey: "agent:main:test",
      agentId: "main",
      capabilityToolNames: new Set(["image_generate", "video_generate"]),
      includeEmptySnapshots: true,
    });
  });

  registerCliMcpPreparationTests({
    getFixture: () => fixture,
    createConfig: () => createCliBackendConfig({ bundleMcp: true }),
  });

  it("uses loopback-scoped tools when building bundled MCP CLI prompts", async () => {
    const skillLibraryAuthoring: SkillLibraryAuthoringCapability = {
      target: "personal",
      defaultTarget: "workspace",
      multipleProfiles: true,
      bind: vi.fn(),
      invoke: vi.fn(),
    };
    registerTestMemoryPromptBuilder(({ availableTools }) =>
      availableTools.has("memory_search")
        ? ["## Memory Recall", `tools=${[...availableTools].toSorted().join(",")}`, ""]
        : [],
    );
    const getActiveMcpLoopbackRuntime = vi.fn(createLoopbackRuntime);
    const ensureMcpLoopbackServer = vi.fn(createTestMcpLoopbackServer);
    const createMcpLoopbackServerConfig = vi.fn(createTestMcpLoopbackServerConfig);
    const activateMcpLoopbackClientGrantCapture = vi.fn(() => ({
      captureNativeToolAuthority: vi.fn((_names: readonly string[] | null) => true),
      prepareWorkspaceBinding: () => {
        throw new Error("No child workspaces in this test.");
      },
    }));
    const deactivateMcpLoopbackClientGrantCapture = vi.fn(() => true);
    const mintMcpLoopbackClientGrant = vi.fn(createTestMcpLoopbackClientGrant);
    const revokeMintedMcpLoopbackClientGrant = vi.fn(() => true);
    const resolveMcpLoopbackScopedTools = vi.fn((_scope: McpProjectionParams) => ({
      agentId: "main",
      tools: [
        createCliMcpTool("memory_search", "Memory Search", "Search memory"),
        {
          name: "fake_web_tool",
          label: "Fake web tool",
          description: "Test network content capability",
          parameters: Type.Object({}, { additionalProperties: false }),
          resultContentSource: "network" as const,
          execute: vi.fn(async () => ({ content: [] })),
        },
      ],
    }));
    setCliRunnerPrepareTestDeps({
      getActiveMcpLoopbackRuntime,
      ensureMcpLoopbackServer,
      createMcpLoopbackServerConfig,
      activateMcpLoopbackClientGrantCapture,
      deactivateMcpLoopbackClientGrantCapture,
      mintMcpLoopbackClientGrant,
      revokeMintedMcpLoopbackClientGrant,
      resolveMcpLoopbackScopedTools,
    });
    setRawCliBackendForPrepareTest(createNativeArgMcpBackend());
    const baselineContext = await fixture.prepare({
      sessionKey: "main",
      agentId: "worker",
      provider: "native-cli",
      config: createCliBackendConfig({ bundleMcp: true }),
    });
    const context = await fixture.prepare({
      sessionKey: "main",
      agentId: "worker",
      provider: "native-cli",
      runId: "run-test-loopback-prompt-tools",
      skillLibraryAuthoring,
      config: createCliBackendConfig({ bundleMcp: true }),
      scheduledToolPolicy: {
        version: 1,
        mode: "account",
        ownerSessionKey: "agent:worker:discord:group:ops",
        ownerAccountId: "default",
      },
      cliSessionBinding: {
        sessionId: "cli-session",
        promptToolNamesHash: "old-tool-surface",
        ...(baselineContext.preparedBackend.mcpConfigHash
          ? { mcpConfigHash: baselineContext.preparedBackend.mcpConfigHash }
          : {}),
        ...(baselineContext.preparedBackend.mcpResumeHash
          ? { mcpResumeHash: baselineContext.preparedBackend.mcpResumeHash }
          : {}),
      },
    });

    const projected = resolveMcpLoopbackScopedTools.mock.calls.at(-1)?.[0];
    const grantContext = mintMcpLoopbackClientGrant.mock.calls.at(-1)?.[0]?.context;
    expect(projected).toBeDefined();
    expect(grantContext).toBeDefined();
    const {
      cfg: projectedConfig,
      authProfileStore,
      authProfileStoreAgentDir,
      skillLibraryAuthoring: projectedAuthoring,
      context: projectedContext,
    } = expectDefined(projected, "projected tool context");
    expect(projectedConfig).toEqual(expect.any(Object));
    expect(authProfileStore).toMatchObject({ version: 1, profiles: {} });
    expect(authProfileStoreAgentDir).toEqual(expect.any(String));
    expect(projectedContext).toEqual(grantContext);
    expect(projectedAuthoring).toBe(skillLibraryAuthoring);
    expect(mintMcpLoopbackClientGrant).toHaveBeenLastCalledWith(
      expect.objectContaining({ skillLibraryAuthoring }),
    );
    expect(grantContext).not.toHaveProperty("skillLibraryAuthoring");
    expect(projectedContext).toMatchObject({
      sessionKey: "agent:worker:main",
      sessionId: expect.any(String),
      runId: "run-test-loopback-prompt-tools",
      workspaceDir: expect.any(String),
      modelProvider: "native-cli",
      modelId: "test-model",
      scheduledToolPolicy: {
        version: 1,
        mode: "account",
        ownerSessionKey: "agent:worker:discord:group:ops",
        ownerAccountId: "default",
      },
    });
    expect(context.resultContentSourceByToolName?.get("fake_web_tool")).toBe("network");
    expect(context.resultContentSourceByToolName?.get("memory_search")).toBeUndefined();
    expect(context.systemPrompt).toContain("## Memory Recall");
    expect(context.systemPrompt).toContain("tools=fake_web_tool,memory_search");
    expect(context.systemPromptReport.tools.entries.map((entry) => entry.name)).toEqual([
      "memory_search",
      "fake_web_tool",
    ]);
    expect(context.promptToolNamesHash).toBe(
      hashCliSessionText(JSON.stringify(["fake_web_tool", "memory_search"])),
    );
    expect(context.reusableCliSession).toEqual({
      mode: "invalidate",
      invalidatedReason: "prompt-tools",
    });
  });

  it("fails bundled MCP preparation when the loopback runtime is unavailable", async () => {
    registerTestMemoryPromptBuilder(({ availableTools }) =>
      availableTools.has("memory_search")
        ? ["## Memory Recall", `tools=${[...availableTools].toSorted().join(",")}`, ""]
        : [],
    );
    const getActiveMcpLoopbackRuntime = vi.fn(() => undefined);
    const ensureMcpLoopbackServer = vi.fn(async () => {
      throw new Error("loopback unavailable");
    });
    const createMcpLoopbackServerConfig = vi.fn(createTestMcpLoopbackServerConfig);
    const resolveMcpLoopbackScopedTools = vi.fn(() => ({
      agentId: "main",
      tools: [createCliMcpTool("memory_search", "Memory Search", "Search memory")],
    }));
    setCliRunnerPrepareTestDeps({
      getActiveMcpLoopbackRuntime,
      ensureMcpLoopbackServer,
      createMcpLoopbackServerConfig,
      resolveMcpLoopbackScopedTools,
    });
    setRawCliBackendForPrepareTest(createNativeArgMcpBackend());
    await expect(
      fixture.prepare({
        sessionKey: "agent:main:test",
        provider: "native-cli",
        config: createCliBackendConfig({ bundleMcp: true }),
      }),
    ).rejects.toThrow(/loopback unavailable/);

    expect(ensureMcpLoopbackServer).toHaveBeenCalledTimes(1);
    expect(getActiveMcpLoopbackRuntime).toHaveBeenCalledTimes(1);
    expect(createMcpLoopbackServerConfig).not.toHaveBeenCalled();
    expect(resolveMcpLoopbackScopedTools).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "host selection",
      observed: ["Read", "Bash", "Write"],
      selected: ["Read"],
      projected: ["Read"],
      capabilities: ["read"],
    },
    {
      name: "observed empty surface",
      observed: [],
      selected: undefined,
      projected: [],
      capabilities: [],
    },
  ])(
    "bounds native authority by $name",
    async ({ observed, selected, projected, capabilities }) => {
      const { capture, observe, projectNativeToolAuthority, captureNativeToolAuthority } =
        await prepareNativeAuthority(
          capabilities,
          selected === undefined
            ? {}
            : { cliToolAvailability: { native: selected, openClaw: ["message"] } },
        );
      capture.activate("native-capture", () => {});
      observe(observed);

      expect(projectNativeToolAuthority).toHaveBeenCalledExactlyOnceWith(projected);
      expect(captureNativeToolAuthority).toHaveBeenLastCalledWith(capabilities);
    },
  );

  it.each([
    {
      name: "missing runtime snapshot",
      tools: undefined,
      invalidProjection: false,
      error: "invalid tool list",
    },
    {
      name: "mixed runtime snapshot",
      tools: ["Read", 7],
      invalidProjection: false,
      error: "invalid tool list",
    },
    {
      name: "non-canonical backend projection",
      tools: ["Read", "Bash"],
      invalidProjection: true,
      error: 'non-canonical native capability "Bash"',
    },
  ])(
    "clears native authority before rejecting a $name",
    async ({ tools, invalidProjection, error }) => {
      const {
        capture,
        observe,
        mintMcpLoopbackClientGrant,
        projectNativeToolAuthority,
        captureNativeToolAuthority,
      } = await prepareNativeAuthority(["read"]);
      expect(
        mintMcpLoopbackClientGrant.mock.calls[0]?.[0]?.context.nativeCronCreatorToolAllowlist,
      ).toBeNull();
      expect(projectNativeToolAuthority).not.toHaveBeenCalled();
      expect(captureNativeToolAuthority).not.toHaveBeenCalled();
      capture.activate("native-capture", () => {});
      observe(["Read"]);
      expect(projectNativeToolAuthority).toHaveBeenCalledExactlyOnceWith(["Read"]);
      expect(captureNativeToolAuthority.mock.calls).toEqual([[null], [["read"]]]);
      projectNativeToolAuthority.mockClear();

      if (invalidProjection) {
        projectNativeToolAuthority.mockReturnValue(["Bash"]);
      }
      expect(() => observe(tools)).toThrow(error);
      expect(captureNativeToolAuthority).toHaveBeenLastCalledWith(null);
      if (invalidProjection) {
        expect(projectNativeToolAuthority).toHaveBeenCalledExactlyOnceWith(["Read", "Bash"]);
      } else {
        expect(projectNativeToolAuthority).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["unactivated", "stale"] as const)(
    "rejects native authority updates while capture is %s",
    async (state) => {
      const { capture, observe, projectNativeToolAuthority, captureNativeToolAuthority } =
        await prepareNativeAuthority(["read"]);
      if (state === "stale") {
        capture.activate("native-capture", () => {});
        observe(["Read"]);
        captureNativeToolAuthority.mockReturnValue(false);
        projectNativeToolAuthority.mockClear();
      }

      expect(() => observe(["Read", "Bash"])).toThrow("capture is no longer active");
      expect(projectNativeToolAuthority).not.toHaveBeenCalled();
    },
  );

  it("fails closed with upgrade guidance when a backend cannot enforce a runtime toolsAllow", async () => {
    const getActiveMcpLoopbackRuntime = vi.fn(createLoopbackRuntime);
    setCliRunnerPrepareTestDeps({
      getActiveMcpLoopbackRuntime,
    });

    const run = fixture.prepare({
      config: createCliBackendConfig({ bundleMcp: true }),
      toolsAllow: ["read", "web_search"],
    });
    await expect(run).rejects.toBeInstanceOf(AgentHarnessToolPolicyError);
    await expect(run).rejects.toThrow(
      `CLI backend "test-cli" cannot enforce this run's tool cap. Upgrade its plugin and retry; if current, ask its maintainer to add exact-cap support. OpenClaw did not start the run.`,
    );

    expect(getActiveMcpLoopbackRuntime).not.toHaveBeenCalled();
  });

  it("materializes runtime toolsAllow for selectable backends without bundle MCP", async () => {
    const resolveExecutionArgs = vi.fn((context: { baseArgs: readonly string[] }) => [
      ...context.baseArgs,
    ]);
    const resolveMcpLoopbackPolicyTools = vi.fn((_scope: McpProjectionParams) => ({
      agentId: "main",
      tools: ["write", "apply_patch"].map((name) => ({ name })),
    }));
    setRawCliBackendForPrepareTest({
      id: "selectable-cli",
      pluginId: "selectable-plugin",
      bundleMcp: false,
      nativeToolMode: "selectable",
      toolAvailabilityEnforcement: "execution-args",
      resolveExecutionArgs,
      config: createJsonlStdinBackendConfig("selectable-cli"),
    });
    setCliRunnerPrepareTestDeps({ resolveMcpLoopbackPolicyTools });

    const originalToolsAllow = ["write"];
    const context = await fixture.prepare({
      provider: "selectable-cli",
      sessionKey: "agent:main:main",
      modelProvider: "policy-provider",
      model: "policy-model",
      messageProvider: "telegram",
      senderId: "tools-owner",
      senderIsOwner: false,
      clientCaps: ["original-client"],
      toolsAllow: originalToolsAllow,
    });
    const bindQuestionAuthority = expectDefined(
      context.bindQuestionAnswerAuthority,
      "question authority",
    );
    const questionAuthority = bindQuestionAuthority(() => {});
    originalToolsAllow.push("exec");
    const caller = {
      messageProvider: "telegram",
      senderId: "tools-owner",
      senderIsOwner: false,
      disableTools: false,
      clientCaps: ["original-client"],
      toolsAllow: ["write"],
      traceAuthorized: false,
    };
    expect(context.params.toolsAllow).toBeUndefined();
    expect(() => questionAuthority.assertCaller(caller)).not.toThrow();
    expect(() => questionAuthority.assertCaller({ ...caller, toolsAllow: undefined })).toThrow(
      "caller policy",
    );
    expect(() => questionAuthority.assertCaller({ ...caller, clientCaps: [] })).toThrow(
      "caller policy",
    );

    expect(context.params.cliToolAvailability).toEqual({
      native: [],
      openClaw: ["write", "apply_patch"],
    });
    expect(resolveMcpLoopbackPolicyTools).toHaveBeenCalledWith(
      expect.objectContaining({ context: expect.objectContaining({ toolsAllow: ["write"] }) }),
    );
  });

  it.each([
    "direct-with-placeholder",
    "reply-owned",
    "caller-retired",
    "request-cancelled",
    "retained-after-exit",
  ] as const)("binds prepared %s native questions to the actual CLI creator", async (mode) => {
    const config = { tools: { exec: { security: "full", ask: "off" } } } satisfies OpenClawConfig;
    const runId = `native-question-${mode}`;
    const admission = prepareSystemAgentRunAdmission(
      config,
      runId,
      "main",
      "native-question-proof",
    );
    const sourceAbort = new AbortController();
    const requestAbort = new AbortController();
    let callerCurrent = true;
    const promptDelivered = createDeferred();
    const nativeToolCallId = `native-input-${mode}`;
    const questionId = `${nativeToolCallId}:0`;
    const request = {
      toolName: "AskUserQuestion",
      toolCallId: nativeToolCallId,
      abortSignal: requestAbort.signal,
      questions: [
        {
          id: "choice",
          header: "Choice",
          question: "Continue?",
          isOther: true,
          options: [{ label: "Continue" }, { label: "Stop" }],
        },
      ],
    };
    let retainedRequest: CliBackendExecuteContextV2["requestUserInput"] | undefined;
    let nativeAnswer:
      | Awaited<ReturnType<CliBackendExecuteContextV2["requestUserInput"]>>
      | undefined;
    const execute: CliBackendExecuteV2 = async function* (execution) {
      retainedRequest = execution.requestUserInput;
      expect(execution.modelId).toBe("creator-model");
      if (mode !== "retained-after-exit") {
        nativeAnswer = await execution.requestUserInput(request);
      }
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "completed",
        session_id: "native-session",
      };
    };
    setRawCliBackendForPrepareTest({
      id: "native-question-cli",
      pluginId: "native-question-plugin",
      bundleMcp: false,
      nativeToolMode: "selectable",
      toolAvailabilityEnforcement: "execution-args",
      resolveExecutionArgs: ({ baseArgs }) => [...baseArgs],
      prepareExecution: async () => ({ executeV2: execute }),
      config: {
        ...createJsonlStdinBackendConfig("/bin/sh"),
        args: [],
      },
    });
    const session = fixture.session;
    const original = {
      sessionId: session.sessionTarget.sessionId,
      sessionKey: session.sessionTarget.sessionKey,
      sessionFile: session.sessionFile,
      workspaceDir: session.dir,
      cwd: session.dir,
      agentId: "main",
      provider: "native-question-cli",
      modelProvider: "question-policy",
      model: "creator-model",
      config,
      messageProvider: "telegram",
      senderId: "question-owner",
      senderIsOwner: false,
      clientCaps: ["creator-client"],
      approvalReviewerDeviceId: "creator-reviewer",
      cliToolAvailability: { native: ["AskUserQuestion"], openClaw: [] },
    };
    const sourceRoute = { provider: original.modelProvider, model: original.model };
    const caller = {
      senderIsOwner: false,
      disableTools: false,
      messageProvider: "telegram",
      senderId: "question-owner",
      clientCaps: ["creator-client"],
      approvalReviewerDeviceId: "creator-reviewer",
      traceAuthorized: mode === "reply-owned",
    };
    let sourceOperation: ReplyOperation | undefined;
    let answeringPlaceholder: ReplyOperation | undefined;
    let cleanup: (() => Promise<void>) | undefined;
    try {
      if (mode === "reply-owned") {
        sourceOperation = createReplyOperation({
          sessionId: original.sessionId,
          sessionKey: original.sessionKey,
          resetTriggered: false,
        });
        await sourceOperation.bindToolAuthoritySnapshotAsync(
          prepareReplyToolAuthority({
            run: { ...original, provider: sourceRoute.provider, traceAuthorized: true },
          }),
        );
      }
      const toolAuthorityFingerprint =
        await sourceOperation?.bindToolAuthorityRouteAsync(sourceRoute);
      const context = await fixture.prepare({
        ...original,
        runId,
        timeoutMs: 10_000,
        preparedRunAdmission: admission,
        abortSignal: sourceAbort.signal,
        assertCurrent: () => {
          if (!callerCurrent) {
            throw new Error("original CLI caller retired");
          }
        },
        replyOperation: sourceOperation,
        toolAuthorityFingerprint,
        onPartialReply: async () => promptDelivered.resolve(),
      });
      cleanup = context.preparedBackend.cleanup;
      sourceOperation?.setPhase("running");
      const target = context.executionTarget;
      if (target.kind !== "plugin") {
        throw new Error("Expected the prepared native plugin execution target");
      }
      await withQuestionGateway(async (gateway) => {
        getRuntimeConfigMock.mockImplementation(() =>
          expectDefined(getRuntimeConfigSnapshot(), "isolated question Gateway config"),
        );
        const processRun = executePluginOwnedProcess({
          context,
          execute: target.execute,
          executionCommand: "/bin/sh",
          executionArgs: [],
          env: { PATH: "/bin:/usr/bin" },
          prompt: context.params.prompt,
          useResume: false,
          noOutputTimeoutMs: 5_000,
          consumeStdout: () => {},
        });
        void processRun.catch(() => undefined);
        try {
          if (mode === "retained-after-exit") {
            await processRun;
            const invoke = expectDefined(retainedRequest, "retained native input callback");
            await expect(invoke(request)).resolves.toMatchObject({ status: "cancelled" });
            expect(gateway.requests).toHaveLength(0);
            return;
          }
          await Promise.race([
            promptDelivered.promise,
            processRun.then(() => {
              throw new Error("Native process ended before its question was presented");
            }),
          ]);
          if (mode === "direct-with-placeholder") {
            answeringPlaceholder = createReplyOperation({
              sessionId: original.sessionId,
              sessionKey: original.sessionKey,
              resetTriggered: false,
            });
            const nextRoute = { provider: "next-policy", model: "next-model" };
            await answeringPlaceholder.bindToolAuthoritySnapshotAsync(
              prepareReplyToolAuthority({
                run: { ...original, ...nextRoute, clientCaps: [] },
              }),
            );
            await answeringPlaceholder.bindToolAuthorityRouteAsync(nextRoute);
            expect(getSessionControllerOperation(original.sessionKey)).toBe(answeringPlaceholder);
          }
          const answer = () =>
            claimPendingAgentQuestionAnswerFromCaller({
              sessionKey: original.sessionKey,
              text: "Continue",
              caller,
              assertSourceCurrent: () => {},
            });
          if (mode === "caller-retired") {
            callerCurrent = false;
            await expect(answer()).rejects.toThrow("original CLI caller retired");
            expect(
              gateway.requests.filter((frame) => frame.method === "question.resolve"),
            ).toHaveLength(0);
            gateway.manager.resolve(questionId, { answers: { choice: ["Continue"] } });
            await processRun;
            expect(nativeAnswer).toMatchObject({ status: "cancelled" });
            expect(sourceAbort.signal.aborted).toBe(false);
            expect(requestAbort.signal.aborted).toBe(false);
            expect(
              getAdmittedRunDelegatedAuthority(context.params.admittedRunContext),
            ).toBeDefined();
          } else if (mode === "request-cancelled") {
            requestAbort.abort();
            await processRun;
            expect(nativeAnswer).toMatchObject({ status: "cancelled" });
            await expect(answer()).resolves.toBe(false);
            await expect(gateway.manager.waitAnswer(questionId)).resolves.toMatchObject({
              status: "cancelled",
            });
          } else {
            await expect(
              claimPendingAgentQuestionAnswerFromCaller({
                sessionKey: original.sessionKey,
                text: "Continue",
                caller: { ...caller, clientCaps: [] },
                assertSourceCurrent: () => {},
              }),
            ).rejects.toThrow("caller policy");
            expect(
              gateway.requests.filter((frame) => frame.method === "question.resolve"),
            ).toHaveLength(0);
            await expect(answer()).resolves.toBe(true);
            await processRun;
            expect(nativeAnswer).toEqual({ status: "answered", answers: { choice: ["Continue"] } });
            if (sourceOperation) {
              expect(sourceOperation.toolAuthorityRoute).toEqual(sourceRoute);
            }
          }
        } finally {
          requestAbort.abort();
          sourceAbort.abort();
          await processRun.catch(() => undefined);
        }
      });
    } finally {
      requestAbort.abort();
      sourceAbort.abort();
      answeringPlaceholder?.complete();
      sourceOperation?.complete();
      admission.close();
      await cleanup?.();
    }
  });

  it("preserves preparation refusal when cleanup fails", async () => {
    const cleanup = vi.fn(async () => {
      throw new Error("preparation cleanup failed");
    });
    const prepareExecution = vi.fn(async () => ({ cleanup }));
    setRawCliBackendForPrepareTest({
      id: "settings-cli",
      pluginId: "settings-plugin",
      bundleMcp: false,
      nativeToolMode: "selectable",
      toolAvailabilityEnforcement: "prepare-execution",
      prepareExecution,
      config: createJsonlStdinBackendConfig("settings-cli"),
    });

    const cleanupScope = createAgentCleanupScope();
    const run = cleanupScope.run(() =>
      fixture.prepare({
        provider: "settings-cli",
        disableTools: true,
        oneShotCliRun: true,
      }),
    );
    await expect(run).rejects.toBeInstanceOf(AgentHarnessToolPolicyError);
    await expect(run).rejects.toThrow(
      "did not enforce exact per-run tool availability during execution preparation",
    );
    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({ toolAvailability: { native: [], openClaw: [] } }),
    );
    expect(cleanup).toHaveBeenCalledOnce();
    expect(cleanupScope.outcome).toBe("uncertain");
  });

  it.each(["selectable", "always-on"] as const)(
    "rejects disableTools before initializing MCP when a %s backend cannot disable native tools",
    async (nativeToolMode) => {
      const getActiveMcpLoopbackRuntime = vi.fn(() => ({
        port: 31783,
        ownerToken: "synthetic-loopback-owner",
      }));
      setCliRunnerPrepareTestDeps({ getActiveMcpLoopbackRuntime });
      setRawCliBackendForPrepareTest({
        id: "native-cli",
        pluginId: "native-plugin",
        bundleMcp: true,
        bundleMcpMode: "codex-config-overrides",
        nativeToolMode,
        config: createJsonlStdinBackendConfig("native-cli"),
      });

      await expect(
        fixture.prepare({
          provider: "native-cli",
          disableTools: true,
        }),
      ).rejects.toThrow(
        "CLI backend native-cli cannot run with tools disabled because it exposes native tools",
      );
      expect(getActiveMcpLoopbackRuntime).not.toHaveBeenCalled();
    },
  );

  it("privately forwards isolated-completion system prompts to bundled preparation", async () => {
    const { dir } = fixture.session;
    const prepareExecution = vi.fn(async () => ({
      isolatedCompletionEnforced: true as const,
      toolAvailabilityEnforced: true as const,
    }));
    setRawCliBackendForPrepareTest({
      id: "google-gemini-cli",
      pluginId: "google",
      bundleMcp: false,
      nativeToolMode: "selectable",
      toolAvailabilityEnforcement: "prepare-execution",
      prepareExecution,
      config: createArgBackendConfig("gemini", ["--prompt", "{prompt}"], "jsonl"),
    });

    const context = await fixture.prepare({
      provider: "google-gemini-cli",
      executionMode: "side-question",
      isolatedCompletion: true,
      extraSystemPrompt: "Return only valid JSON.",
      cliToolAvailability: { native: [], openClaw: [] },
    });

    expect(context.systemPromptReport.modelProfile).toBeUndefined();
    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        isolatedCompletionCwd: dir,
        isolatedCompletionModelId: "test-model",
        isolatedCompletionPrompt: "latest ask",
        isolatedCompletionSystemPrompt: "Return only valid JSON.",
      }),
    );
  });

  it("rejects a CLI backend that does not adopt isolated completion", async () => {
    const cleanup = vi.fn(async () => {});
    const prepareExecution = vi.fn(async () => ({
      cleanup,
      toolAvailabilityEnforced: true as const,
    }));
    setRawCliBackendForPrepareTest({
      id: "external-cli",
      pluginId: "external",
      bundleMcp: false,
      nativeToolMode: "selectable",
      toolAvailabilityEnforcement: "prepare-execution",
      prepareExecution,
      config: {
        ...createJsonlStdinBackendConfig("external-cli"),
        sessionMode: "none",
      },
    });

    await expect(
      fixture.prepare({
        provider: "external-cli",
        executionMode: "side-question",
        isolatedCompletion: true,
        cliToolAvailability: { native: [], openClaw: [] },
      }),
    ).rejects.toMatchObject({
      code: "unsupported",
      message:
        'CLI backend "external-cli" does not support isolated completion; OpenClaw did not start the run.',
    });
    expect(cleanup).toHaveBeenCalledOnce();
  });

  it.each([false, true])("limits node Claude to skill_library (%s)", async (intersected) => {
    using prepareSandbox = vi
      .spyOn(workspaceSandbox, "preparePluginHarnessWorkspace")
      .mockRejectedValue(new Error("host sandbox requested"));
    const native = intersected ? [] : ["Read"];
    const skillLibraryAuthoring: SkillLibraryAuthoringCapability = {
      target: "personal",
      defaultTarget: "workspace",
      multipleProfiles: true,
      bind: vi.fn(),
      invoke: vi.fn(),
    };
    const resolveMcpLoopbackScopedTools = vi.fn(() => ({
      agentId: "main",
      tools: [
        createCliMcpTool("skill_library", "Skill Library", "Manage personal skills"),
        createCliMcpTool("read", "Read", "Read a host file"),
      ],
    }));
    setCliRunnerPrepareTestDeps({
      resolveMcpLoopbackScopedTools,
      resolveMcpLoopbackPolicyTools: resolveMcpLoopbackScopedTools,
    });
    const prepareExecution = vi.fn(async () => ({ toolAvailabilityEnforced: true as const }));
    setRawCliBackendForPrepareTest({
      id: "claude-cli",
      pluginId: "anthropic",
      bundleMcp: false,
      nativeToolMode: "selectable",
      toolAvailabilityEnforcement: "prepare-execution",
      prepareExecution,
      config: createJsonlStdinBackendConfig("claude"),
    });

    const context = await fixture.prepare({
      provider: "claude-cli",
      sessionEntry: { execHost: "node", execNode: "node-a" } as never,
      ...(intersected
        ? {
            sessionKey: fixture.session.sessionTarget.sessionKey,
            config: { agents: { defaults: { sandbox: { mode: "all" } } } },
            toolsAllow: intersectSessionEventToolsAllow(["skill_*", "read"], ["*_library", "read"]),
          }
        : { cliToolAvailability: { native, openClaw: ["skill_workshop", "skill_library"] } }),
      skillLibraryAuthoring,
    });

    expect(prepareExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        toolAvailability: { native, openClaw: ["skill_library"] },
      }),
    );
    expect(context.params.cliToolAvailability).toEqual({
      native,
      openClaw: ["skill_library"],
    });

    expect(resolveMcpLoopbackScopedTools).toHaveBeenCalledWith(
      expect.objectContaining({
        skillLibraryAuthoring: { ...skillLibraryAuthoring, defaultTarget: "personal" },
      }),
    );
    expect(prepareSandbox).not.toHaveBeenCalled();
    expect(context.nodeSkillWorkshop?.name).toBe("skill_library");
    expect(context.systemPromptReport.tools.entries.map((tool) => tool.name)).toContain(
      "skill_library",
    );

    await context.preparedBackend.cleanup?.();
  });

  it.each([
    {
      name: "materializes exact availability when the caller did not provide it",
      readExecutable: true,
      cliToolAvailability: undefined,
      hookToolsAllow: ["read"],
      projectedToolNames: ["read", "message"],
    },
    {
      name: "keeps existing CLI availability as the upper bound",
      readExecutable: false,
      cliToolAvailability: { native: [], openClaw: ["read", "message"] },
      hookToolsAllow: ["read", "write"],
      projectedToolNames: ["read", "message", "write"],
    },
  ])(
    "applies before_prompt_build tool filtering before CLI guidance and submission: $name",
    async ({ cliToolAvailability, hookToolsAllow, projectedToolNames, readExecutable }) => {
      const prepareExecution = vi.fn(async () => ({ toolAvailabilityEnforced: true as const }));
      const mintMcpLoopbackClientGrant = vi.fn(createTestMcpLoopbackClientGrant);
      const hookRunner = {
        hasHooks: vi.fn((hookName: string) => hookName === "before_prompt_build"),
        runBeforePromptBuild: vi.fn(async () => ({ toolsAllow: hookToolsAllow })),
      };
      mockGetGlobalHookRunner.mockReturnValue(hookRunner as never);
      setRawCliBackendForPrepareTest({
        id: "claude-cli",
        pluginId: "anthropic",
        bundleMcp: true,
        bundleMcpMode: "claude-config-file",
        nativeToolMode: "selectable",
        toolAvailabilityEnforcement: "prepare-execution",
        prepareExecution,
        config: createJsonlStdinBackendConfig("claude"),
      });
      const projectedTools = projectedToolNames.map((name) =>
        name === "read" && !readExecutable ? markAgentToolExecutionUnavailable({ name }) : { name },
      );
      setCliRunnerPrepareTestDeps({
        getActiveMcpLoopbackRuntime: vi.fn(createLoopbackRuntime),
        mintMcpLoopbackClientGrant,
        resolveMcpLoopbackPolicyTools: vi.fn(() => ({
          agentId: "main",
          tools: projectedTools,
        })),
        resolveMcpLoopbackScopedTools: vi.fn(() => ({
          agentId: "main",
          tools: projectedTools,
        })),
      });
      const finalizePromptForResolvedTools = vi.fn(
        ({ prompt, messageToolAvailable }: { prompt: string; messageToolAvailable: boolean }) =>
          `${prompt}\nmessage-tool-available:${messageToolAvailable}`,
      );

      const context = await fixture.prepare({
        provider: "claude-cli",
        ...(cliToolAvailability ? { cliToolAvailability } : {}),
        finalizePromptForResolvedTools,
      });

      expect(hookRunner.runBeforePromptBuild).toHaveBeenCalledTimes(1);
      expect(hookRunner.runBeforePromptBuild.mock.invocationCallOrder[0]).toBeLessThan(
        prepareExecution.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
      );
      expect(context.params.cliToolAvailability).toEqual({
        native: [],
        openClaw: ["read"],
      });
      expect(prepareExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          toolAvailability: { native: [], openClaw: ["read"] },
        }),
      );
      expect(mintMcpLoopbackClientGrant.mock.calls[0]?.[0]?.context.toolsAllow).toEqual(["read"]);
      expect(context.systemPromptReport.tools.entries.map((entry) => entry.name)).toEqual(["read"]);
      expect(context.toolNames).toEqual(readExecutable ? ["read"] : []);
      expect(finalizePromptForResolvedTools).toHaveBeenCalledWith({
        prompt: "latest ask",
        messageToolAvailable: false,
      });
      expect(context.params.prompt).toContain("message-tool-available:false");
      expect(context.params.prompt).toContain(
        "This turn has no current conversation. Reply normally in your final assistant message",
      );
      expect(context.params.prompt).not.toContain("message(action=send)");
      expect(context.params.prompt).not.toContain("target required this turn");
      expect(context.params.transcriptPrompt).toBe("latest ask");
      await context.preparedBackend.cleanup?.();
    },
  );

  it("fails closed when a prompt hook restricts an always-on CLI backend", async () => {
    const hookRunner = {
      hasHooks: vi.fn((hookName: string) => hookName === "before_prompt_build"),
      runBeforePromptBuild: vi.fn(async () => ({ toolsAllow: ["read"] })),
    };
    mockGetGlobalHookRunner.mockReturnValue(hookRunner as never);
    setRawCliBackendForPrepareTest({
      id: "test-cli",
      pluginId: "test-plugin",
      bundleMcp: false,
      nativeToolMode: "always-on",
      config: createArgBackendConfig("test-cli"),
    });

    await expect(fixture.prepare({ provider: "test-cli" })).rejects.toThrow(
      'CLI backend "test-cli" cannot enforce before_prompt_build tool restrictions',
    );
  });

  it("preserves an existing user MCP timeout beside the generated Claude loopback", async () => {
    const userMcpConfigPath = path.join(fixture.session.dir, "user-mcp.json");
    fs.writeFileSync(
      userMcpConfigPath,
      JSON.stringify({
        mcpServers: {
          localUser: {
            type: "http",
            url: "http://127.0.0.1:43119/mcp",
            timeout: 12_345,
          },
        },
      }),
    );
    setRawCliBackendForPrepareTest({
      id: "claude-cli",
      pluginId: "anthropic",
      bundleMcp: true,
      bundleMcpMode: "claude-config-file",
      config: {
        ...createJsonlStdinBackendConfig("claude"),
        resumeArgs: ["--resume", "{sessionId}"],
        jsonlDialect: "claude-stream-json",
      },
    });
    setCliRunnerPrepareTestDeps({
      getActiveMcpLoopbackRuntime: vi.fn(createLoopbackRuntime),
    });

    let cleanup: (() => Promise<void>) | undefined;
    let mergedCleanup: (() => Promise<void>) | undefined;
    try {
      const context = await fixture.prepare({
        sessionKey: "agent:main:main",
        provider: "claude-cli",
        config: createCliBackendConfig(),
      });
      cleanup = context.preparedBackend.cleanup;
      expect(context.managedMcpToolTimeoutMs).toBe(3_610_000);
      const args = context.preparedBackend.backend.args ?? [];
      const generatedConfigPath = expectDefined(
        args[args.indexOf("--mcp-config") + 1],
        "generated Claude MCP config path",
      );
      const generatedConfig = JSON.parse(
        fs.readFileSync(generatedConfigPath, "utf-8"),
      ) as NonNullable<Parameters<typeof prepareCliBundleMcpConfig>[0]["additionalConfig"]>;
      expect(generatedConfig.mcpServers.openclaw?.timeout).toBe(3_610_000);

      const merged = await prepareCliBundleMcpConfig({
        enabled: true,
        mode: "claude-config-file",
        backend: {
          command: "claude",
          args: ["--print", "--mcp-config", userMcpConfigPath],
          resumeArgs: ["--resume", "{sessionId}", "--mcp-config", userMcpConfigPath],
        },
        workspaceDir: fixture.session.dir,
        additionalConfig: generatedConfig,
      });
      mergedCleanup = merged.cleanup;
      const mergedArgs = merged.backend.args ?? [];
      const mcpConfigPath = expectDefined(
        mergedArgs[mergedArgs.indexOf("--mcp-config") + 1],
        "merged Claude MCP config path",
      );
      const readConfig = () =>
        JSON.parse(fs.readFileSync(mcpConfigPath, "utf-8")) as {
          mcpServers?: Record<string, { headers?: Record<string, string>; timeout?: number }>;
        };

      expect(readConfig().mcpServers).toMatchObject({
        openclaw: { timeout: 3_610_000 },
        localUser: { timeout: 12_345 },
      });

      await prepareCliBundleMcpCaptureAttempt({
        preparedBackend: merged,
        captureKey: "attempt-timeout-proof",
      });

      expect(readConfig().mcpServers).toMatchObject({
        openclaw: {
          timeout: 3_610_000,
          headers: { "x-openclaw-cli-capture-key": "attempt-timeout-proof" },
        },
        localUser: { timeout: 12_345 },
      });
    } finally {
      await mergedCleanup?.();
      await cleanup?.();
    }
  });

  it("serves only the openclaw MCP server for ring-zero runs", async () => {
    const { dir, sessionFile, sessionTarget } = fixture.session;
    const getActiveMcpLoopbackRuntime = vi.fn(() => undefined);
    const resolveExecutionArgs = vi.fn(
      (context: {
        baseArgs: readonly string[];
        toolAvailability?: { native: readonly string[]; openClaw: readonly string[] };
      }) => [
        ...context.baseArgs,
        "--tools",
        context.toolAvailability?.native.join(",") ?? "default",
        "--allowedTools",
        context.toolAvailability?.openClaw.join(",") ?? "",
      ],
    );
    setCliRunnerPrepareTestDeps({ getActiveMcpLoopbackRuntime });
    setRawCliBackendForPrepareTest({
      id: "claude-cli",
      pluginId: "anthropic",
      bundleMcp: true,
      bundleMcpMode: "claude-config-file",
      nativeToolMode: "selectable",
      toolAvailabilityEnforcement: "execution-args",
      resolveExecutionArgs,
      config: {
        ...createJsonlStdinBackendConfig("claude"),
        resumeArgs: ["--print", "--resume", "{sessionId}"],
        jsonlDialect: "claude-stream-json",
      },
    });

    const config = createCliBackendConfig();
    const runId = "run-test-openclaw-mcp";
    const admission = prepareSystemAgentRunAdmission(config, runId, "main", "cli-ring-zero-test");
    const params: RunCliAgentParams & { systemAgentTool: SystemAgentToolOptions } = {
      preparedRunAdmission: admission,
      sessionId: "session-test",
      sessionFile,
      sessionTarget,
      workspaceDir: dir,
      prompt: "latest ask",
      provider: "claude-cli",
      model: "test-model",
      timeoutMs: 1_000,
      runId,
      config,
      systemAgentTool: { surface: "cli" },
      cliToolAvailability: {
        native: [],
        openClaw: ["openclaw"],
      },
    };
    try {
      const context = await prepareCliRunContext(params);
      try {
        expect(getActiveMcpLoopbackRuntime).not.toHaveBeenCalled();
        expect(context.mcpDeliveryCapture).toBeUndefined();
        const args = context.preparedBackend.backend.args ?? [];
        expect(args).toContain("--strict-mcp-config");
        expect(args).not.toContain("--tools");
        expect(args).not.toContain("--allowedTools");
        expect(context.preparedBackend.backend.resumeArgs).toEqual(
          expect.arrayContaining(["--strict-mcp-config"]),
        );
        expect(resolveExecutionArgs).not.toHaveBeenCalled();
        expect(context.params.cliToolAvailability).toEqual({
          native: [],
          openClaw: ["openclaw"],
        });
        const mcpConfigPath = expectDefined(
          args[args.indexOf("--mcp-config") + 1],
          'args[args.indexOf("--mcp-config") + 1] test invariant',
        );
        const raw = JSON.parse(fs.readFileSync(mcpConfigPath, "utf-8")) as {
          mcpServers?: Record<string, { env?: Record<string, string> }>;
        };
        expect(Object.keys(raw.mcpServers ?? {})).toEqual(["openclaw"]);
        expect(raw.mcpServers?.openclaw?.env).toMatchObject({
          OPENCLAW_TOOLS_MCP_TOOLS: "openclaw",
          OPENCLAW_TOOLS_MCP_SYSTEM_AGENT_SURFACE: "cli",
        });
      } finally {
        await context.preparedBackend.cleanup?.();
      }
    } finally {
      admission.close();
    }
  });

  it.each([
    {
      name: "invalidates orphaned claude-cli transcripts during run preparation",
      sessionId: "orphaned-claude-sid",
      hasContent: true,
      hasOrphan: true,
      withCwdHash: true,
      checksTranscript: true,
      checksOrphan: true,
      expected: { mode: "invalidate", invalidatedReason: "orphaned-tool-use" },
    },
    {
      name: "keeps auth-boundary invalidation ahead of orphaned transcript checks",
      sessionId: "orphaned-claude-sid",
      authProfileId: "anthropic:old-profile",
      hasContent: true,
      hasOrphan: true,
      withCwdHash: true,
      checksTranscript: false,
      checksOrphan: false,
      expected: { mode: "invalidate", invalidatedReason: "auth-profile" },
    },
    {
      name: "preserves a Claude native-control resume when the local transcript is absent",
      sessionId: "native-claude-session",
      controlOperation: "compact" as const,
      hasContent: false,
      hasOrphan: true,
      checksTranscript: false,
      checksOrphan: false,
      expected: { mode: "reuse", sessionId: "native-claude-session" },
    },
    {
      name: "ignores stored CLI session candidates when the backend disables sessions",
      sessionId: "stale-claude-sid",
      sessionMode: "none" as const,
      hasContent: false,
      hasOrphan: false,
      checksTranscript: false,
      checksOrphan: false,
      expected: { mode: "none" },
    },
  ])("$name", async (testCase) => {
    const { dir } = fixture.session;
    if (testCase.controlOperation) {
      setActiveNodeContexts([{ nodeId: "active-mac" }]);
    }
    setCliBackendForPrepareTest({
      sessionMode: testCase.sessionMode,
      reseedFromRawTranscriptWhenUncompacted: testCase.sessionMode === "none",
    });
    const transcriptCheck = vi.fn(async () => testCase.hasContent);
    const orphanCheck = vi.fn(async () => testCase.hasOrphan);
    setCliRunnerPrepareTestDeps({
      claudeCliSessionTranscriptHasContent: transcriptCheck,
      claudeCliSessionTranscriptHasOrphanedToolUse: orphanCheck,
    });
    const cliSessionBinding = {
      sessionId: testCase.sessionId,
      ...(testCase.withCwdHash ? { cwdHash: hashCliSessionText(dir) } : {}),
      ...(testCase.authProfileId ? { authProfileId: testCase.authProfileId } : {}),
    };

    const context = await fixture.prepare({
      sessionKey: "agent:main:telegram:direct:peer",
      prompt: testCase.controlOperation ? "/compact" : "follow-up",
      provider: "claude-cli",
      model: "opus",
      cliSessionBinding,
      cliSessionId: testCase.sessionId,
      controlOperation: testCase.controlOperation,
      config: { skills: { entries: { fixture: { env: { SKILL_FIXTURE_URL: "own" } } } } },
      skillsSnapshot: { prompt: "", skills: [{ name: "fixture" }] },
    });
    expect(context.preparedBackend.skillEnv).toEqual(
      testCase.controlOperation ? undefined : { SKILL_FIXTURE_URL: "own" },
    );

    const transcriptArgs = { sessionId: testCase.sessionId, workspaceDir: dir };
    if (testCase.checksTranscript) {
      expect(transcriptCheck).toHaveBeenCalledWith(expect.objectContaining(transcriptArgs));
    } else {
      expect(transcriptCheck).not.toHaveBeenCalled();
    }
    if (testCase.checksOrphan) {
      expect(orphanCheck).toHaveBeenCalledWith(
        expect.objectContaining({ ...transcriptArgs, throughCheckpointId: undefined }),
      );
    } else {
      expect(orphanCheck).not.toHaveBeenCalled();
    }
    expect(context.reusableCliSession).toEqual(testCase.expected);
    if (testCase.controlOperation) {
      expect(context.params.prompt).toBe("/compact");
    }
  });

  it.each([
    {
      name: "reuses a completed Claude checkpoint despite a later pending parent tool",
      fork: true,
      checkpoint: "selected",
      pendingAtCheckpoint: false,
      expected: { mode: "reuse", sessionId: "checkpoint-parent" },
    },
    {
      name: "invalidates an unfinished Claude checkpoint despite a later parent tool result",
      fork: true,
      checkpoint: "selected",
      pendingAtCheckpoint: true,
      expected: { mode: "invalidate", invalidatedReason: "orphaned-tool-use" },
    },
    {
      name: "leaves missing Claude checkpoints to native resume instead of inspecting the parent tail",
      fork: true,
      checkpoint: "missing",
      pendingAtCheckpoint: false,
      expected: { mode: "reuse", sessionId: "checkpoint-parent" },
    },
    {
      name: "keeps ordinary Claude resumes tied to the unfinished transcript tail",
      fork: false,
      checkpoint: "selected",
      pendingAtCheckpoint: false,
      expected: { mode: "invalidate", invalidatedReason: "orphaned-tool-use" },
    },
  ])("$name", async ({ checkpoint, pendingAtCheckpoint, fork, expected }) => {
    const { dir } = fixture.session;
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, ".claude"));
    setCliBackendForPrepareTest();
    const projectDir = resolveClaudeCliProjectDirForWorkspace({ workspaceDir: dir });
    fs.mkdirSync(projectDir, { recursive: true });
    const toolUse = { type: "tool_use", id: "parent-tool", name: "Bash", input: {} };
    const rows = [
      {
        type: "assistant",
        uuid: "selected",
        message: {
          role: "assistant",
          content: pendingAtCheckpoint ? [toolUse] : [{ type: "text", text: "Completed reply" }],
        },
      },
      { type: "user", message: { role: "user", content: "x".repeat(1024 * 1024) } },
      pendingAtCheckpoint
        ? {
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "parent-tool", content: "ok" }],
            },
          }
        : { type: "assistant", message: { role: "assistant", content: [toolUse] } },
    ];
    fs.writeFileSync(
      path.join(projectDir, "checkpoint-parent.jsonl"),
      rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
    );

    const context = await fixture.prepare({
      sessionKey: "agent:main:telegram:direct:peer",
      provider: "claude-cli",
      model: "opus",
      cliSessionId: "checkpoint-parent",
      forkCliSessionOnResume: fork,
      cliSessionBinding: {
        sessionId: "checkpoint-parent",
        cwdHash: hashCliSessionText(dir),
        forkNextResume: fork ? true : undefined,
        resumeCheckpointId: checkpoint,
      },
    });

    expect(context.reusableCliSession).toEqual(expected);
  });

  it("keeps overlapping runs on their own skill settings", async () => {
    vi.stubEnv("SHARED_FIXTURE_API_KEY", undefined);
    vi.stubEnv("FIRST_FIXTURE_URL", undefined);
    const childEnvs: Record<string, string | undefined>[] = [];
    let duringFirst: (() => Promise<unknown>) | undefined;
    setCliBackendForPrepareTest({
      command: process.execPath,
      prepareExecution: async () => ({
        async *executeV2({ env }) {
          childEnvs.push({ key: env.SHARED_FIXTURE_API_KEY, url: env.FIRST_FIXTURE_URL });
          const nested = duringFirst;
          duringFirst = undefined;
          await nested?.();
          yield { type: "result", subtype: "success", result: "done", session_id: randomUUID() };
        },
      }),
    });
    const { runPreparedCliAgent } = await import("../cli-runner.js");
    const run = async (session: string, skill: string, apiKey: string) =>
      await runPreparedCliAgent(
        await fixture.prepare({
          provider: "claude-cli",
          model: "opus",
          runId: session,
          sessionId: session,
          sessionKey: `agent:main:${session}`,
          timeoutMs: 30_000,
          config: {
            skills: {
              entries: {
                first: { apiKey, env: { FIRST_FIXTURE_URL: "first-only" } },
                second: { apiKey },
              },
            },
          },
          skillsSnapshot: {
            prompt: "",
            skills: [{ name: skill, primaryEnv: "SHARED_FIXTURE_API_KEY" }],
          },
        }),
      );
    duringFirst = async () => {
      await run("other-agent", "second", "second-account");
      await run("key-replaced", "first", "replaced-key");
    };
    await run("long-running", "first", "original-key");

    expect(childEnvs).toEqual([
      { key: "original-key", url: "first-only" },
      { key: "second-account", url: undefined },
      { key: "replaced-key", url: "first-only" },
    ]);
  });

  it.each(["skill", "gateway", "default", "missing", "orphaned"] as const)(
    "validates cold Claude resume in the effective child root: %s",
    async (source) => {
      const { dir } = fixture.session;
      const home = path.join(dir, "home");
      const configDir = path.join(dir, "child-claude");
      vi.stubEnv("HOME", home);
      vi.stubEnv("CLAUDE_CONFIG_DIR", source === "gateway" ? configDir : undefined);
      const skillOnly = ["skill", "missing", "orphaned"].includes(source);
      const config: OpenClawConfig = skillOnly
        ? { skills: { entries: { "claude-root": { env: { CLAUDE_CONFIG_DIR: configDir } } } } }
        : {};
      const sessionId = "stored-claude-session";
      // Independent fixture path: do not use the resolver under test to create the transcript.
      const root = source === "default" ? path.join(home, ".claude") : configDir;
      const project = path.join(
        root,
        "projects",
        fs.realpathSync(dir).replace(/[^a-zA-Z0-9]/g, "-"),
      );
      if (source !== "missing") {
        fs.mkdirSync(project, { recursive: true });
        fs.writeFileSync(
          path.join(project, sessionId + ".jsonl"),
          JSON.stringify({
            type: "assistant",
            message: {
              role: "assistant",
              content:
                source === "orphaned"
                  ? [{ type: "tool_use", id: "unanswered", name: "Read", input: {} }]
                  : [{ type: "text", text: "prior answer" }],
            },
          }) + "\n",
        );
      }
      const calls: CliBackendExecuteContextV2[] = [];
      const onMissingCliSessionTranscript = vi.fn(async () => {});
      setCliBackendForPrepareTest({
        command: process.execPath,
        prepareExecution: async () => ({
          async *executeV2(call) {
            calls.push(call);
            const nativeId = call.args.includes("--resume") ? sessionId : "fresh-claude-session";
            fs.mkdirSync(project, { recursive: true });
            fs.appendFileSync(
              path.join(project, nativeId + ".jsonl"),
              JSON.stringify({
                type: "assistant",
                message: { role: "assistant", content: "continued" },
              }) + "\n",
            );
            yield {
              type: "result",
              subtype: "success",
              result: "continued",
              session_id: nativeId,
            };
          },
        }),
      });
      const context = await fixture.prepare({
        provider: "claude-cli",
        model: "opus",
        config,
        skillsSnapshot: { prompt: "", skills: skillOnly ? [{ name: "claude-root" }] : [] },
        onMissingCliSessionTranscript,
        cliSessionBinding: { sessionId, cwdHash: hashCliSessionText(dir) },
        cliSessionId: sessionId,
      });
      const invalidatedReason =
        source === "missing"
          ? "missing-transcript"
          : source === "orphaned"
            ? "orphaned-tool-use"
            : undefined;
      expect(context.reusableCliSession).toEqual(
        invalidatedReason
          ? { mode: "invalidate", invalidatedReason }
          : { mode: "reuse", sessionId },
      );
      expect(process.env.CLAUDE_CONFIG_DIR).toBe(source === "gateway" ? configDir : undefined);
      const { runPreparedCliAgent } = await import("../cli-runner.js");
      const result = await runPreparedCliAgent(context);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.env.CLAUDE_CONFIG_DIR).toBe(source === "default" ? undefined : configDir);
      if (invalidatedReason) {
        expect(calls[0]?.args).not.toContain("--resume");
      } else {
        expect(calls[0]?.args).toEqual(expect.arrayContaining(["--resume", sessionId]));
      }
      expect(result.meta.agentMeta?.cliSessionBinding?.sessionId).toBe(
        invalidatedReason ? "fresh-claude-session" : sessionId,
      );
      if (source === "missing") {
        expect(onMissingCliSessionTranscript).toHaveBeenCalledExactlyOnceWith(sessionId);
      } else {
        expect(onMissingCliSessionTranscript).not.toHaveBeenCalled();
      }
      expect(process.env.CLAUDE_CONFIG_DIR).toBe(source === "gateway" ? configDir : undefined);
    },
  );

  it("keeps old-account history private after replacement and native-session clear", async () => {
    const account = "test:b";
    const { sessionTarget } = fixture.session;
    const agentDir = mainAgentDir();
    saveAuthProfileStore(
      createAuthProfileStoreFixture({
        "test:a": { type: "token", provider: "test-cli", token: "synthetic-account-a" },
        "test:b": { type: "token", provider: "test-cli", token: "synthetic-account-b" },
      }),
      agentDir,
    );
    const inputs: string[] = [];
    let turn = 0;
    const execute: CliBackendExecuteV2 = async function* (execution) {
      inputs.push(execution.prompt);
      const sessionId = "native-" + ++turn;
      yield { type: "system", subtype: "init", session_id: sessionId };
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "completed",
        session_id: sessionId,
      };
    };
    setRawCliBackendForPrepareTest({
      id: "test-cli",
      pluginId: "test-plugin",
      authEpochMode: "profile-only",
      autoSelectAuthProfile: false,
      prepareExecution: async () => ({ executeV2: execute }),
      parseJsonlEvent: (line) => {
        const event = JSON.parse(line);
        return event.type === "result"
          ? { kind: "result", text: event.result, sessionId: event.session_id }
          : null;
      },
      config: {
        ...createJsonlStdinBackendConfig("/bin/sh"),
        args: [],
        resumeArgs: ["--resume", "{sessionId}"],
        sessionIdFields: ["session_id"],
        reseedFromRawTranscriptWhenUncompacted: true,
      },
    });
    const runTurn = async (authProfileId: string, prompt: string) => {
      const entry = expectDefined(loadSessionEntryReadOnly(sessionTarget), "session");
      const binding = getCliSessionBinding(entry, "test-cli");
      const runId = "history-proof-" + turn;
      await patchSessionEntryCore(sessionTarget, (current) => ({
        ...current,
        activeWriterRunId: runId,
      }));
      const admission = prepareSystemAgentRunAdmission({}, runId, "main", "history-proof");
      try {
        const recorder = createUserTurnTranscriptRecorder({
          input: { text: prompt, idempotencyKey: runId },
          target: { ...sessionTarget, sessionEntry: loadSessionEntryReadOnly(sessionTarget) },
        });
        const context = await fixture.prepare({
          agentDir,
          authProfileId,
          prompt,
          runId,
          preparedRunAdmission: admission,
          userTurnTranscriptRecorder: recorder,
          persistAssistantTranscript: true,
          storePath: sessionTarget.storePath,
          expectedWriterRunId: runId,
          sessionKey: sessionTarget.sessionKey,
          cliSessionBinding: binding,
        });
        const { runPreparedCliAgent } = await import("../cli-runner.js");
        const result = await runPreparedCliAgent(context);
        expect(result.meta.agentMeta?.cliSessionBinding?.sessionId).toBeDefined();
        expect(context.effectiveAuthProfileId).toBe(authProfileId);
        expect(recorder.hasPersisted()).toBe(true);
        await patchSessionEntryCore(sessionTarget, (current) => {
          applyCliSessionBindingResult(current, "test-cli", result.meta.agentMeta);
          return current;
        });
      } finally {
        admission.close();
      }
    };
    await runTurn("test:a", "account A private history");
    await runTurn(account, "replacement turn");
    expect(inputs.at(-1)).not.toContain("account A private history");
    const entry = expectDefined(loadSessionEntryReadOnly(sessionTarget), "replacement");
    expect(getCliSessionBinding(entry, "test-cli")?.authProfileId).toBe(account);
    clearCliSession(entry, "test-cli");
    replaceSessionEntrySync(sessionTarget, entry);
    await runTurn(account, "recovery");
    expect(inputs.at(-1)).toContain("recovery");

    expect(inputs.at(-1)).not.toContain("account A private history");
  });

  it.each([
    ["direct", "a partial reply"],
    ["spawned", "a partial reply"],
    ["direct", "no reply"],
    ["spawned", "no reply"],
  ])("keeps a stopped first turn's PNG in a %s fork after %s", async (kind, reply) => {
    const { dir, sessionTarget } = fixture.session;
    const parent = SessionManager.open(sessionTarget, dir);
    const png = createSolidPngBuffer(1, 1, { r: 15, g: 125, b: 255 });
    const saved = await saveMediaBuffer(png, "image/png");
    const screenshot = {
      ...makeUserMessage("Remember the code AMBER-HERON-731.", 1),
      idempotencyKey: "first:user",
      __openclaw: {
        media: [{ kind: "image", url: `media://inbound/${saved.id}` }],
        mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
      },
    };
    await parent.appendMessageAsync(screenshot);
    if (reply === "a partial reply") {
      const partial = await appendInjectedAssistantMessageToTranscript({
        ...sessionTarget,
        message: "The card shows",
        abortMeta: { aborted: true, origin: "rpc", runId: "first" },
      });
      expect(partial.ok).toBe(true);
    }
    const prompt = "What code did I give you earlier?";
    const ordinary = await fixture.prepare({ sessionKey: sessionTarget.sessionKey, prompt });
    expect(ordinary.openClawHistoryPrompt).toBeUndefined();

    const sessionKey = "agent:main:subagent:fork-history";
    const forkRequesterUserEntryId =
      kind === "spawned"
        ? await SessionManager.appendMessageToTranscriptAsync(
            sessionTarget,
            makeUserMessage("Spawn a fork to read the code.", 2),
          )
        : undefined;
    const fork = await forkSessionEntryFromParent({
      entryPatch: { forked: { forkRequesterUserEntryId } },
      agentId: sessionTarget.agentId,
      fallbackEntry: { sessionId: "", updatedAt: 2 },
      storePath: sessionTarget.storePath,
      parentSessionKey: sessionTarget.sessionKey,
      sessionKey,
    });
    if (fork.status !== "forked") {
      throw new Error(`Expected a transcript fork, got ${fork.status}`);
    }
    const child = {
      sessionId: fork.fork.sessionId,
      sessionFile: fork.fork.sessionFile,
      sessionKey,
      sessionEntry: fork.sessionEntry,
      sessionTarget: { ...sessionTarget, sessionId: fork.fork.sessionId, sessionKey },
      prompt,
    };
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: prompt, idempotencyKey: "fork-opening" },
      target: { ...child.sessionTarget, sessionEntry: fork.sessionEntry },
    });
    await recorder.persistApproved();
    const fresh = await fixture.prepare({ ...child, userTurnTranscriptRecorder: recorder });
    expect(fresh.openClawHistoryPrompt).toContain("AMBER-HERON-731");
    expect(fresh.openClawHistoryPrompt?.split(prompt)).toHaveLength(2);

    const resumed = await fixture.prepare({ ...child, cliSessionId: "child-native-session" });
    expect(resumed.openClawHistoryPrompt).toBeUndefined();

    setCliBackendForPrepareTest({
      prepareExecution: async () => ({ executeV2: vi.fn<CliBackendExecuteV2>() }),
    });
    const claude = await fixture.prepare({
      ...child,
      provider: "claude-cli",
      model: "opus",
      userTurnTranscriptRecorder: recorder,
    });
    expect(claude.forkImages?.map((image) => image.data)).toEqual([png.toString("base64")]);
  });

  it.each([
    { provider: "claude-cli", requester: false, older: 1 },
    { provider: "claude-cli", requester: true, older: 1 },
    { provider: "claude-cli", requester: true, older: 8 },
    { provider: "google-gemini-cli", requester: false, older: 2 },
    { provider: "google-gemini-cli", requester: true, older: 1 },
    { provider: "google-gemini-cli", requester: false, older: 1, stopped: true },
    { provider: "claude-cli", requester: false, older: 8, stopped: true },
    { provider: "claude-cli", requester: true, older: 8, stopped: true },
    { provider: "claude-cli", requester: true, older: 1, longCaption: true },
    { provider: "claude-cli", requester: true, older: 7, longCaption: true, separateOlder: true },
    {
      provider: "claude-cli",
      requester: false,
      older: 8,
      stopped: true,
      separateOlder: true,
      stoppedFirst: true,
    },
  ])(
    "gives a fresh $provider fork screenshots from answered parent turns (requester: $requester, older: $older, stopped: $stopped, stoppedFirst: $stoppedFirst, caption: $longCaption)",
    async ({ provider, requester, older, stopped, longCaption, separateOlder, stoppedFirst }) => {
      const { dir, sessionTarget } = fixture.session;
      setCliBackendForPrepareTest(
        provider === "claude-cli"
          ? { prepareExecution: async () => ({ executeV2: vi.fn<CliBackendExecuteV2>() }) }
          : {
              id: "google-gemini-cli",
              pluginId: "google",
              modelProvider: "google",
              imageArg: "@",
              reseedFromRawTranscriptWhenUncompacted: true,
            },
      );
      const parent = SessionManager.open(sessionTarget, dir);
      const pngs = Array.from({ length: older }, (_, index) =>
        createSolidPngBuffer(1, 1, { r: 200, g: 40, b: 90 + index }),
      );
      const saved = await Promise.all(pngs.map((png) => saveMediaBuffer(png, "image/png")));
      const olderCaption = longCaption
        ? "What is in this screenshot?".padEnd(11_000, "o")
        : "What is in this screenshot?";
      const stoppedPng = createSolidPngBuffer(1, 1, { r: 15, g: 125, b: 255 });
      const appendStopped = async () => {
        const savedStopped = await saveMediaBuffer(stoppedPng, "image/png");
        const stoppedMessage = {
          ...makeUserMessage("Read the stopped screenshot.", stoppedFirst ? 1 : 2),
          idempotencyKey: "stopped:user",
          __openclaw: {
            media: [{ kind: "image", url: `media://inbound/${savedStopped.id}` }],
            mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
          },
        };
        await parent.appendMessageAsync(stoppedMessage);
        const partial = await appendInjectedAssistantMessageToTranscript({
          ...sessionTarget,
          message: "The stopped picture shows",
          abortMeta: { aborted: true, origin: "rpc", runId: "stopped" },
        });
        expect(partial.ok).toBe(true);
      };
      if (stopped && stoppedFirst) {
        await appendStopped();
      }
      for (const media of separateOlder ? saved.map((image) => [image]) : [saved]) {
        const screenshot = {
          ...makeUserMessage(olderCaption, stoppedFirst ? 2 : 1),
          __openclaw: {
            media: media.map((image) => ({ kind: "image", url: `media://inbound/${image.id}` })),
            mediaImageLayout: {
              slots: media.map((_, factIndex) => ({ kind: "inline", factIndex })),
            },
          },
        };
        await parent.appendMessageAsync(screenshot);
        const reply = await appendInjectedAssistantMessageToTranscript({
          ...sessionTarget,
          message: "A pink square.",
        });
        expect(reply.ok).toBe(true);
      }
      if (stopped && !stoppedFirst) {
        await appendStopped();
      }
      const sessionKey = "agent:main:subagent:screenshot-fork";
      const currentPng = createSolidPngBuffer(1, 1, { r: 10, g: 180, b: 240 });
      const current = requester ? await saveMediaBuffer(currentPng, "image/png") : undefined;
      const finalInstruction = "Use only the new image for the final answer.";
      const requestCaption = longCaption
        ? "Spawn a fork to inspect the screenshot.".padEnd(4_000 - finalInstruction.length, "r") +
          finalInstruction
        : "Spawn a fork to inspect the screenshot.";
      const forkRequesterUserEntryId = await parent.appendMessageAsync({
        ...makeUserMessage(requestCaption, 3),
        ...(current && {
          __openclaw: {
            media: [{ kind: "image", url: `media://inbound/${current.id}` }],
            mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
          },
        }),
      });
      const fork = await forkSessionEntryFromParent({
        entryPatch: { forked: { forkRequesterUserEntryId } },
        agentId: sessionTarget.agentId,
        fallbackEntry: { sessionId: "", updatedAt: 2 },
        storePath: sessionTarget.storePath,
        parentSessionKey: sessionTarget.sessionKey,
        sessionKey,
      });
      if (fork.status !== "forked") {
        throw new Error(`Expected a transcript fork, got ${fork.status}`);
      }
      const prompt = "Describe the screenshot the user sent earlier.";
      const child = {
        provider,
        sessionId: fork.fork.sessionId,
        sessionFile: fork.fork.sessionFile,
        sessionKey,
        sessionEntry: fork.sessionEntry,
        sessionTarget: { ...sessionTarget, sessionId: fork.fork.sessionId, sessionKey },
        prompt,
      };
      const recorder = createUserTurnTranscriptRecorder({
        input: { text: prompt, idempotencyKey: "screenshot-fork-opening" },
        target: { ...child.sessionTarget, sessionEntry: fork.sessionEntry },
      });
      await recorder.persistApproved();

      const fresh = await fixture.prepare({ ...child, userTurnTranscriptRecorder: recorder });
      expect(fresh.openClawHistoryPrompt).toContain("What is in this screenshot?");
      expect([fresh.openClawHistoryPrompt, fresh.resumeContext].join("\n")).toContain(
        requestCaption,
      );
      const images = fresh.historyImages ?? fresh.forkImages;
      const expectedAnswered = stoppedFirst ? pngs.slice(-7) : pngs;
      expect(images?.map((image) => image.data)).toEqual(
        [...(requester ? [currentPng] : []), ...(stopped ? [stoppedPng] : []), ...expectedAnswered]
          .slice(0, 8)
          .map((png) => png.toString("base64")),
      );

      if (provider === "google-gemini-cli") {
        expect(fresh.openClawHistoryPrompt).toContain(`${olderCaption}\n[Screenshot 1]`);
        if (requester) {
          expect(fresh.openClawHistoryPrompt).toContain(`${requestCaption}\n[Screenshot 2]`);
        }
      }
      if (provider === "claude-cli") {
        const context = expectDefined(fresh.resumeContext, "image captions");
        const json = expectDefined(
          context.match(/```json\n([\s\S]*?)\n```/u)?.[1],
          "quoted captions",
        );
        const captions: unknown = JSON.parse(json);
        expect(captions).toMatchObject([
          ...(stopped && stoppedFirst
            ? [{ content: expect.stringContaining("Read the stopped screenshot."), images: [1] }]
            : []),
          ...(separateOlder
            ? expectedAnswered.map((_, index) => ({ images: [index + (stoppedFirst ? 2 : 1)] }))
            : [
                {
                  reference: "[Image message 1]",
                  images: pngs.map((_, index) => index + 1),
                },
              ]),
          ...(stopped && !stoppedFirst
            ? [
                {
                  content: expect.stringContaining("Read the stopped screenshot."),
                  images: [older + 1],
                },
              ]
            : []),
          ...(requester
            ? [
                {
                  content: expect.stringContaining(requestCaption),
                  images: [older + (stopped ? 1 : 0) + 1],
                },
              ]
            : []),
        ]);
      }
      setCliRunnerPrepareTestDeps({
        claudeCliSessionTranscriptHasContent: vi.fn(async () => true),
        claudeCliSessionTranscriptHasOrphanedToolUse: vi.fn(async () => false),
      });
      const resumed = await fixture.prepare({ ...child, cliSessionId: "child-native-session" });
      expect(resumed.reusableCliSession.mode).toBe("reuse");
      expect(resumed.historyImages ?? resumed.forkImages).toBeUndefined();
    },
  );

  it("does not replay the already-admitted current user turn during fresh CLI recovery", async () => {
    await withAuthenticatedHistory("claude-cli", async (prepare) => {
      fixture.appendTranscript({
        id: "prior",
        parentId: null,
        timestamp: "2020-01-01T00:00:00.000Z",
        message: { role: "user", content: "prior task", timestamp: 1 },
      });
      const { sessionTarget } = fixture.session;
      const recorder = createUserTurnTranscriptRecorder({
        input: { text: "latest ask", idempotencyKey: "recovery-current-turn" },
        target: {
          ...sessionTarget,
          sessionEntry: { sessionId: sessionTarget.sessionId, updatedAt: 1 },
        },
      });
      await recorder.persistApproved();
      expect(recorder.getAdmissionReceipt()).toBeDefined();
      setCliBackendForPrepareTest({ reseedFromRawTranscriptWhenUncompacted: true });
      const context = await prepare({
        provider: "claude-cli",
        model: "opus",
        userTurnTranscriptRecorder: recorder,
      });
      expect(context.openClawHistoryPrompt).toContain("User: prior task");
      expect(context.openClawHistoryPrompt?.split("latest ask")).toHaveLength(2);
    });
  });

  it.each([false, true])("orders newest-first fork results (overflow: %s)", async (overflow) => {
    await withAuthenticatedHistory("test-cli", async () => {
      setRawCliBackendForPrepareTest({
        ...buildDefaultTestCliBackend(),
        visitForkHistory: async ({ turns }, visit) => {
          const first = expectDefined(turns[0], "first inherited reply");
          const second = expectDefined(turns[1], "second inherited reply");
          for (const [turn, text] of [
            [second, "result-two-a"],
            [second, "result-two-b"],
            [first, "result-one"],
          ] as const) {
            visit(turn.index, {
              toolCallId: text,
              toolName: "read_file",
              isError: false,
              timestamp: turn.completedAt,
              text: overflow && text !== "result-two-b" ? text.padStart(140_000, "x") : text,
            });
          }
          return true;
        },
      });
      const { dir, sessionTarget } = fixture.session;
      const parent = SessionManager.open(sessionTarget, dir);
      for (const name of ["one", "two"]) {
        await parent.appendMessageAsync(makeUserMessage("question-" + name, Date.now()));
        await parent.appendMessageAsync({
          role: "assistant",
          content: [{ type: "text", text: "answer-" + name }],
          api: "openai-responses",
          provider: "test-cli",
          model: "test-model",
          usage: makeZeroUsageSnapshot(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
      }
      await patchSessionEntryCore(sessionTarget, () => ({
        cliSessionBindings: { "test-cli": { sessionId: "native-parent" } },
      }));
      const sessionKey = "agent:main:subagent:indexed-results";
      const fork = await forkSessionEntryFromParent({
        agentId: sessionTarget.agentId,
        fallbackEntry: { sessionId: "", updatedAt: 1 },
        storePath: sessionTarget.storePath,
        parentSessionKey: sessionTarget.sessionKey,
        sessionKey,
      });
      if (fork.status !== "forked") {
        throw new Error("Expected a transcript fork, got " + fork.status);
      }
      const context = await fixture.prepare({
        provider: "test-cli",
        model: "test-model",
        sessionId: fork.fork.sessionId,
        sessionFile: fork.fork.sessionFile,
        sessionKey,
        sessionEntry: fork.sessionEntry,
        sessionTarget: { ...sessionTarget, sessionId: fork.fork.sessionId, sessionKey },
        authProfileId: "history-test:account",
        agentDir: mainAgentDir(),
        prompt: "Continue.",
      });
      const history = expectDefined(context.openClawHistoryPrompt, "fork history");
      if (overflow) {
        expect(history.match(/result-one|result-two-a|result-two-b/gu)).toEqual([
          "result-two-a",
          "result-two-b",
        ]);
        return;
      }
      expect(
        history.match(
          /question-one|result-one|answer-one|question-two|result-two-a|result-two-b|answer-two/gu,
        ),
      ).toEqual([
        "question-one",
        "result-one",
        "answer-one",
        "question-two",
        "result-two-a",
        "result-two-b",
        "answer-two",
      ]);
    });
  });

  it("recovers an empty-display Gemini read only in an admitted fork of its completed reply", async () => {
    await withAuthenticatedHistory("google-gemini-cli", async (prepare) => {
      const { dir, sessionTarget } = fixture.session;
      const home = path.join(dir, "selected-profile");
      const chats = path.join(home, ".gemini", "tmp", "workspace", "chats");
      fs.mkdirSync(chats, { recursive: true });
      const nativeId = "12345678-1234-4234-8234-123456789abc";
      const nativeFile = path.join(chats, "session-2026-12-31T12-00-12345678.jsonl");
      const response = { output: "Batch number: 784", details: { origin: "native read" } };
      const records: unknown[] = [];
      let singleUse = false;
      cliBackendsTesting.resetDepsForTest();
      const stock = expectDefined(
        resolvePluginSetupCliBackend({ backend: "google-gemini-cli" }),
        "Google CLI backend",
      ).backend;
      const visitForkHistory = vi.fn<NonNullable<CliBackendPlugin["visitForkHistory"]>>(
        async (...args) => (await stock.visitForkHistory?.(...args)) ?? false,
      );
      using discovery = vi.spyOn(fs.promises, "opendir");
      const recordingLookups = () =>
        discovery.mock.calls.filter(([directory]) =>
          String(directory).startsWith(path.join(home, ".gemini")),
        ).length;
      const backend: Parameters<typeof setRawCliBackendForPrepareTest>[0] = {
        id: "google-gemini-cli",
        pluginId: "google",
        modelProvider: "google",
        bundleMcp: false,
        visitForkHistory,
        config: {
          ...createJsonlStdinBackendConfig(process.execPath),
          jsonlDialect: "gemini-stream-json",
          sessionMode: "existing",
          resumeArgs: ["--resume", "{sessionId}"],
        },
        prepareExecution: async () => ({
          env: { GEMINI_CLI_HOME: home },
          singleUseSession: singleUse,
          async *executeV2() {
            const timestamp = new Date().toISOString();
            records.push(
              { sessionId: nativeId, projectHash: "not-the-directory-name" },
              { id: "user", type: "user", content: "Read the batch.", timestamp },
              {
                id: "read",
                type: "gemini",
                content: "",
                timestamp,
                toolCalls: [
                  {
                    id: "read-call",
                    name: "read_file",
                    resultDisplay: "",
                    status: "success",
                    timestamp,
                    result: [{ functionResponse: { name: "read_file", response } }],
                  },
                ],
              },
              { id: "reply", type: "gemini", content: "Recorded.", timestamp },
            );
            fs.writeFileSync(
              nativeFile,
              records.map((record) => JSON.stringify(record)).join("\n"),
            );
            yield { type: "init", session_id: nativeId };
            yield {
              type: "tool_use",
              tool_id: "read-call",
              tool_name: "read_file",
              parameters: {},
            };
            yield { type: "tool_result", tool_id: "read-call", status: "success", output: "" };
            yield { type: "message", role: "assistant", content: "Recorded.", delta: true };
            yield { type: "result", status: "success", stats: { total_tokens: 10 } };
          },
        }),
      };
      setRawCliBackendForPrepareTest(backend);
      const parent = SessionManager.open(sessionTarget, dir);
      await parent.appendMessageAsync(
        makeUserMessage("Read the batch, then say only Recorded.", 1),
      );
      const { runPreparedCliAgent } = await import("../cli-runner.js");
      const completed = await runPreparedCliAgent(
        await prepare({
          persistAssistantTranscript: true,
          model: "gemini-3-flash-preview",
        }),
      );
      expect(recordingLookups()).toBe(0);
      expect(visitForkHistory).not.toHaveBeenCalled();
      await patchSessionEntryCore(sessionTarget, (entry) => {
        const next = { ...entry };
        applyCliSessionBindingResult(next, "google-gemini-cli", completed.meta.agentMeta);
        return { cliSessionBindings: next.cliSessionBindings };
      });
      expect(
        await commitBackgroundResultToSession({
          agentId: sessionTarget.agentId,
          sessionKey: sessionTarget.sessionKey,
          text: "Scheduled report without a batch number.",
          idempotencyKey: "scheduled-report",
          config: { session: { store: sessionTarget.storePath } },
        }),
      ).toEqual({ ok: true });
      const sessionKey = "agent:main:subagent:native-history";
      const fork = await forkSessionEntryFromParent({
        agentId: sessionTarget.agentId,
        fallbackEntry: { sessionId: "", updatedAt: 2 },
        storePath: sessionTarget.storePath,
        parentSessionKey: sessionTarget.sessionKey,
        sessionKey,
      });
      if (fork.status !== "forked") {
        throw new Error(`Expected a transcript fork, got ${fork.status}`);
      }
      records.push(
        { id: "next-user", type: "user", content: "Next task" },
        {
          id: "future-read",
          type: "gemini",
          toolCalls: [
            {
              id: "future-call",
              name: "read_file",
              result: [{ functionResponse: { response: { output: "PARENT-ONLY" } } }],
            },
          ],
        },
        { id: "future-reply", type: "gemini", content: "Later." },
      );
      fs.writeFileSync(nativeFile, records.map((record) => JSON.stringify(record)).join("\n"));
      const child = {
        sessionId: fork.fork.sessionId,
        sessionFile: fork.fork.sessionFile,
        sessionKey,
        sessionEntry: fork.sessionEntry,
        sessionTarget: { ...sessionTarget, sessionId: fork.fork.sessionId, sessionKey },
        prompt: "Which batch did the parent read?",
        agentDir: mainAgentDir(),
        authProfileId: "history-test:account",
        provider: "google-gemini-cli",
      };
      const recovered = await fixture.prepare(child);
      expect(recovered.openClawHistoryPrompt).toContain(
        'Tool result (read_file): {"output":"Batch number: 784","details":{"origin":"native read"}}',
      );
      expect(recovered.openClawHistoryPrompt).toContain("Recorded.");
      const history = expectDefined(recovered.openClawHistoryPrompt, "fork history");
      expect(history.indexOf("Tool result (read_file):")).toBeLessThan(
        history.indexOf("Assistant: Recorded."),
      );
      expect(history.indexOf("Assistant: Recorded.")).toBeLessThan(
        history.indexOf("Scheduled report without a batch number."),
      );
      expect(recovered.openClawHistoryPrompt).not.toContain("PARENT-ONLY");
      expect(visitForkHistory).toHaveBeenCalledTimes(1);
      expect(recordingLookups()).toBeGreaterThan(0);
      expect(recovered.reusableCliSession.mode).not.toBe("reuse");
      const canonical = JSON.stringify(await loadTranscriptEvents(sessionTarget));
      expect(canonical).not.toContain('"importedFrom":"google-gemini-cli"');
      expect(canonical).not.toContain('"externalId":"reply"');
      expect(canonical).not.toContain("Batch number: 784");
      expect(completed.meta.agentMeta?.cliSessionBinding?.resumeCheckpointId).toBeUndefined();

      const resumed = await fixture.prepare({ ...child, cliSessionId: "healthy-child" });
      expect(resumed.openClawHistoryPrompt).toBeUndefined();
      expect(visitForkHistory).toHaveBeenCalledTimes(1);
      response.output = "Batch number: 784 @native-batch.txt";
      fs.writeFileSync(nativeFile, records.map((record) => JSON.stringify(record)).join("\n"));
      setRawCliBackendForPrepareTest({
        ...backend,
        config: {
          ...backend.config,
          reseedFromRawTranscriptWhenUncompacted: true,
          freshSessionRecovery: "invalidated-only",
          imageArg: "@",
        },
      });
      const retry = await fixture.prepare({ ...child, cliSessionId: "expired-child" });
      expect(retry.reusableCliSession.mode).toBe("reuse");
      expect(retry.openClawHistoryPrompt).toContain("Recorded.");
      expect(retry.openClawHistoryPrompt).not.toContain("Batch number: 784");
      await runCliRecovery({
        context: retry,
        executeAttempt: async (sessionId) => {
          if (sessionId) {
            throw new FailoverError("Session expired", { reason: "session_expired" });
          }
          expect(retry.openClawHistoryPrompt).toContain(
            String.raw`Tool result (read_file): {"output":"Batch number: 784 \@native-batch.txt","details":{"origin":"native read"}}`,
          );
          expect(retry.openClawHistoryPrompt).not.toContain("PARENT-ONLY");
        },
        finishAttempt: async () => ({ meta: { durationMs: 1 } }),
      });
      response.output = "'".repeat(40_000) + " Batch number: 784 @native-batch.txt";
      fs.writeFileSync(nativeFile, records.map((record) => JSON.stringify(record)).join("\n"));
      const longPrompt = "Which batch? ".padEnd(10_000, "x");
      const fresh = await fixture.prepare({ ...child, prompt: longPrompt });
      const quotedBytes = (prompt: string | undefined) =>
        Buffer.byteLength(JSON.stringify(prompt).replaceAll("'", "''''"));
      expect(quotedBytes(fresh.openClawHistoryPrompt)).toBeLessThan(116_000);
      const boundedRetry = await fixture.prepare({
        ...child,
        prompt: longPrompt,
        cliSessionId: "expired-large-child",
      });
      await runCliRecovery({
        context: boundedRetry,
        executeAttempt: async (sessionId) => {
          if (sessionId) {
            throw new FailoverError("Session expired", { reason: "session_expired" });
          }
          expect(boundedRetry.openClawHistoryPrompt).toContain(
            String.raw`Batch number: 784 \@native-batch.txt`,
          );
          expect(
            quotedBytes(boundedRetry.openClawHistoryPrompt),
            "fresh-retry Gemini history cap",
          ).toBeLessThan(116_000);
        },
        finishAttempt: async () => ({ meta: { durationMs: 1 } }),
      });
      setRawCliBackendForPrepareTest(backend);
      singleUse = true;
      expect((await fixture.prepare(child)).openClawHistoryPrompt).not.toContain(
        "Batch number: 784",
      );
      singleUse = false;
      const isolated = {
        ...sessionTarget,
        sessionId: "isolated-native-history",
        sessionKey: "agent:main:subagent:isolated-native-history",
      };
      await upsertSessionEntryCore(isolated, { sessionId: isolated.sessionId, updatedAt: 1 });
      const isolatedManager = await SessionManager.openAsync(isolated, dir);
      await isolatedManager.appendMessageAsync(makeUserMessage(child.prompt, 2));
      const beforeIsolated = recordingLookups();
      expect(
        (
          await fixture.prepare({
            ...child,
            sessionId: isolated.sessionId,
            sessionTarget: isolated,
            sessionKey: isolated.sessionKey,
            sessionFile: isolated.sessionKey,
            sessionEntry: { sessionId: isolated.sessionId, updatedAt: 1 },
          })
        ).openClawHistoryPrompt,
      ).toBeUndefined();
      expect(recordingLookups()).toBe(beforeIsolated);
      fs.unlinkSync(nativeFile);
      const missing = await fixture.prepare(child);
      expect(missing.openClawHistoryPrompt).toContain("Recorded.");
      expect(missing.openClawHistoryPrompt).not.toContain("Batch number: 784");
    });
  });

  it("recovers completed reads up to the parent checkpoint in a fresh Claude fork", async () => {
    const { dir, sessionTarget } = fixture.session;
    vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, ".claude"));
    setCliBackendForPrepareTest({ reseedFromRawTranscriptWhenUncompacted: true });
    const project = resolveClaudeCliProjectDirForWorkspace({ workspaceDir: dir });
    fs.mkdirSync(project, { recursive: true });
    const tool = (id: string, name: string, text: string) => [
      {
        type: "assistant",
        uuid: id,
        message: { role: "assistant", content: [{ type: "tool_use", id, name }] },
      },
      {
        type: "user",
        uuid: `${id}-result`,
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }],
        },
      },
    ];
    const answer = { role: "assistant", content: [{ type: "text", text: "Recorded" }] };
    const rows = [
      ...tool("first", "Read", "BATCH-784"),
      { type: "assistant", uuid: "reply", message: answer },
      { type: "user", uuid: "next", message: { role: "user", content: "Check the next batch." } },
      ...tool("second", "Read", "BATCH-785"),
      ...tool("send", "mcp__openclaw__message", "Sent."),
      ...tool("later", "Read", "PARENT-ONLY"),
    ];
    fs.writeFileSync(
      path.join(project, "parent.jsonl"),
      rows.map((row) => JSON.stringify(row)).join("\n"),
    );
    const mirror = {
      role: "assistant",
      provider: "openclaw",
      model: "delivery-mirror",
      content: [{ type: "text", text: "Display only" }],
    };
    for (const externalId of ["reply", "send-result"]) {
      fixture.appendTranscript({
        id: externalId,
        parentId: externalId === "reply" ? null : "reply",
        timestamp: new Date(1).toISOString(),
        message: {
          ...(externalId === "reply" ? { ...answer, provider: "claude-cli" } : mirror),
          __openclaw: { importedFrom: "claude-cli", cliSessionId: "parent", externalId },
        },
      });
    }
    const childDir = path.join(dir, "child");
    fs.mkdirSync(childDir);
    const prepare = (resumeCheckpointId: string, forceReuse = false) =>
      fixture.prepare({
        provider: "claude-cli",
        sessionKey: sessionTarget.sessionKey,
        sessionEntry: { sessionId: sessionTarget.sessionId, updatedAt: 1, forkedFromParent: true },
        cliSessionBinding: {
          sessionId: "parent",
          forkNextResume: true,
          resumeCheckpointId,
          forceReuse,
        },
        cwd: forceReuse ? dir : childDir,
        forkCliSessionOnResume: forceReuse,
        requireExplicitMessageTarget: true,
        prompt: "Which batch did the parent read?",
      });
    const fresh = await prepare("send-result");
    expect(fresh.openClawHistoryPrompt).toContain("Recorded");
    expect(fresh.openClawHistoryPrompt).toContain("Tool result (Read): BATCH-784");
    expect(fresh.openClawHistoryPrompt).toContain("Tool result (Read): BATCH-785");
    expect(fresh.openClawHistoryPrompt).not.toContain("Display only");
    expect(fresh.openClawHistoryPrompt).not.toContain("PARENT-ONLY");
    expect((await prepare("missing")).openClawHistoryPrompt).not.toContain("BATCH-784");

    const retry = await prepare("send-result", true);
    expect(retry.reusableCliSession.mode).toBe("reuse");
    expect(retry.openClawHistoryPrompt).not.toContain("BATCH-785");
    await runCliRecovery({
      context: retry,
      executeAttempt: async (sessionId) => {
        if (sessionId) {
          throw new FailoverError("Checkpoint expired", { reason: "session_expired" });
        }
        expect(retry.openClawHistoryPrompt).toContain("BATCH-785");
      },
      finishAttempt: async () => ({ meta: { durationMs: 1 } }),
    });
  });

  it("redelivers conversation and tool results after a native transcript disappears", async () => {
    await withAuthenticatedHistory("claude-cli", async (prepare) => {
      const recoveredAt = "2020-01-02T03:04:05.000Z";
      fixture.appendTranscript({
        id: "msg-1",
        parentId: null,
        timestamp: recoveredAt,
        message: makeUserMessage("prior claude-cli ask", 1),
      });
      fixture.appendTranscript({
        id: "result-1",
        parentId: "msg-1",
        timestamp: "2020-01-02T03:04:06.000Z",
        message: {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "exec",
          isError: false,
          content: [{ type: "text", text: "Archive created at /tmp/example-backup.tar" }],
          timestamp: 2,
        },
      });
      fixture.appendTranscript({
        id: "result-2",
        parentId: "result-1",
        timestamp: "2020-01-02T03:04:07.000Z",
        message: {
          role: "toolResult",
          toolCallId: "call-2",
          toolName: "exec",
          isError: true,
          content: [{ type: "text", text: "Upload failed: destination unavailable" }],
          timestamp: 3,
        },
      });
      setCliBackendForPrepareTest({
        reseedFromRawTranscriptWhenUncompacted: true,
      });
      const transcriptCheck = vi.fn(async () => false);
      const orphanCheck = vi.fn(async () => false);
      setCliRunnerPrepareTestDeps({
        claudeCliSessionTranscriptHasContent: transcriptCheck,
        claudeCliSessionTranscriptHasOrphanedToolUse: orphanCheck,
      });

      const context = await prepare({
        sessionKey: "agent:main:telegram:direct:peer",
        provider: "claude-cli",
        model: "opus",
        cliSessionBinding: { sessionId: "stale-claude-sid" },
        cliSessionId: "stale-claude-sid",
      });

      expect(context.reusableCliSession).toEqual({
        mode: "invalidate",
        invalidatedReason: "missing-transcript",
      });
      expect(context.openClawHistoryPrompt).toContain(
        `[${recoveredAt}] User: prior claude-cli ask`,
      );
      expect(context.openClawHistoryPrompt).toContain(
        "Tool result (exec): Archive created at /tmp/example-backup.tar",
      );
      expect(context.openClawHistoryPrompt).toContain(
        "Tool result (exec) [error]: Upload failed: destination unavailable",
      );
      expect(context.openClawHistoryPrompt).not.toContain(
        "[1970-01-01T00:00:00.001Z] User: prior claude-cli ask",
      );
      expect(context.openClawHistoryPrompt).toContain(
        "Recovered history may be stale; verify current and time-sensitive facts before acting.",
      );
      expect(context.openClawHistoryPrompt).toMatch(
        /<next_user_message>\nlatest ask\n\nThis turn has no current conversation\.[\s\S]*\n<\/next_user_message>$/,
      );
      expect(context.params.transcriptPrompt).toBe("latest ask");
    });
  });

  it("prepares node-placed Claude resumes without Gateway MCP, skills, or transcript checks", async () => {
    fixture.appendTranscript({
      id: "msg-node-1",
      parentId: null,
      timestamp: new Date(1).toISOString(),
      message: { role: "user", content: "gateway-only history", timestamp: 1 },
    });
    const prepareExecution = vi.fn(async () => ({
      env: { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3" },
      secretInput: {
        fd: 3,
        fingerprint: "selected-node-token-fingerprint",
        createData: () => Buffer.from("selected-node-token"),
      },
      clearEnv: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
    }));
    setCliBackendForPrepareTest({
      bundleMcp: true,
      liveSession: true,
      prepareExecution,
      reseedFromRawTranscriptWhenUncompacted: true,
    });
    const ensureMcpLoopbackServer = vi.fn(createTestMcpLoopbackServer);
    const prepareClaudeCliSkillsPluginMock = vi.fn(async () => ({
      args: ["--plugin-dir", "/tmp/gateway-skills"],
      cleanup: vi.fn(async () => undefined),
    }));
    const transcriptCheck = vi.fn(async () => false);
    const orphanCheck = vi.fn(async () => false);
    setCliRunnerPrepareTestDeps({
      ensureMcpLoopbackServer,
      prepareClaudeCliSkillsPlugin: prepareClaudeCliSkillsPluginMock,
      claudeCliSessionTranscriptHasContent: transcriptCheck,
      claudeCliSessionTranscriptHasOrphanedToolUse: orphanCheck,
    });

    await expect(
      fixture.prepare({
        provider: "claude-cli",
        model: "opus",
        sessionEntry: { execHost: "node" } as never,
      }),
    ).rejects.toThrow("node-placed Claude CLI session is missing execNode");
    expect(ensureMcpLoopbackServer).not.toHaveBeenCalled();

    const context = await fixture.prepare({
      sessionKey: "agent:main:catalog-adopt:claude:node",
      provider: "claude-cli",
      model: "opus",
      cliSessionBinding: {
        sessionId: "node-source-session",
        forceReuse: true,
        forkNextResume: true,
      },
      cliSessionId: "node-source-session",
      sessionEntry: {
        execHost: "node",
        execNode: "node-a",
        execCwd: "/work/on-node",
      } as never,
      skillsSnapshot: {
        prompt: "GATEWAY_ONLY_SKILL_PATH=/tmp/gateway-skill/SKILL.md",
        skills: [],
        resolvedSkills: [],
      },
    });

    expect(context.reusableCliSession).toEqual({
      mode: "reuse",
      sessionId: "node-source-session",
    });
    expect(context.openClawHistoryPrompt).toBeUndefined();
    expect(context.claudeSkillsPlugin.args).toEqual([]);
    expect(context.systemPrompt).not.toContain("GATEWAY_ONLY_SKILL_PATH");
    expect(context.mcpDeliveryCapture).toBeUndefined();
    expect(ensureMcpLoopbackServer).not.toHaveBeenCalled();
    expect(prepareClaudeCliSkillsPluginMock).not.toHaveBeenCalled();
    expect(transcriptCheck).not.toHaveBeenCalled();
    expect(orphanCheck).not.toHaveBeenCalled();
    expect(prepareExecution).toHaveBeenCalledOnce();
    expect(context.preparedBackend.env).toMatchObject({
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3",
    });
    expect(context.preparedBackend.secretInput?.fingerprint).toBe(
      "selected-node-token-fingerprint",
    );
    expect(context.preparedBackend.resetEnv).toEqual(
      expect.arrayContaining(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]),
    );
  });

  it.each([
    { name: "a single-use session", singleUse: true, sessionId: "deleted-gemini-sid" },
    { name: "a long message", singleUse: true, sessionId: undefined, padding: "文".repeat(37_000) },
    {
      name: "a long message full of quotes",
      singleUse: true,
      sessionId: undefined,
      padding: '"'.repeat(50_000),
    },
    {
      name: "a long message full of apostrophes",
      singleUse: true,
      sessionId: undefined,
      padding: "'".repeat(27_000),
    },
    {
      name: "a long message full of file mentions",
      singleUse: true,
      sessionId: undefined,
      padding: " @a".repeat(18_000),
      note: "'".repeat(40),
    },
    {
      name: "a history full of apostrophes",
      singleUse: true,
      sessionId: undefined,
      note: "'".repeat(40),
    },
    { name: "the turn after a single-use session", singleUse: false, sessionId: undefined },
    { name: "recovery of a session it resumes", singleUse: false, sessionId: "live-gemini-sid" },
  ])("prepares history for $name", async ({ singleUse, sessionId, padding = "", note }) => {
    await withAuthenticatedHistory("google-gemini-cli", async (prepare) => {
      const { dir, sessionTarget } = fixture.session;
      await SessionManager.open(sessionTarget, dir).appendMessageAsync(
        makeUserMessage("old note ".repeat(4_000), 1),
      );
      await SessionManager.open(sessionTarget, dir).appendMessageAsync(
        makeUserMessage("earlier limited context in @notes.txt and @\u202fsecret.txt", 2),
      );
      await SessionManager.open(sessionTarget, dir).appendMessageAsync(
        makeUserMessage((note ?? "long note ").repeat(1_000), 3),
      );
      setCliBackendForPrepareTest({
        id: "google-gemini-cli",
        pluginId: "google",
        modelProvider: "google",
        sessionMode: "existing",
        reseedFromRawTranscriptWhenUncompacted: true,
        maxPromptArgChars: 24_000,
        imageArg: "@",
        prepareExecution: async () => (singleUse ? { singleUseSession: true as const } : {}),
      });
      const runAuthorizedPromptBuild = vi.fn(async () => undefined);
      mockGetGlobalHookRunner.mockReturnValue({
        hasHooks: () => false,
        runAuthorizedPromptBuild,
      } as never);

      const context = await prepare({
        toolAuthorityFingerprint: "turn-authority",
        sessionKey: "agent:main:main",
        prompt: `limited follow-up on @current.txt${padding}`,
        provider: "google-gemini-cli",
        model: "gemini-3.1-pro-preview",
        cliSessionId: sessionId,
      });

      expect(context.reusableCliSession).toEqual(
        sessionId && !singleUse ? { mode: "reuse", sessionId } : { mode: "none" },
      );
      expect(context.preparedBackend.backend.sessionMode).toBe(singleUse ? "none" : "existing");
      expect(runAuthorizedPromptBuild).toHaveBeenCalledWith(
        expect.objectContaining({
          continuity:
            sessionId && !singleUse
              ? { state: "resumed", history: "none" }
              : { state: "fresh", history: "included" },
        }),
        expect.any(Object),
        expect.any(Object),
      );
      expect(context.openClawHistoryPrompt).toContain(
        padding || note
          ? (note ?? "long note ").repeat(2)
          : "earlier limited context in \\@notes.txt and \\@\u202fsecret.txt",
      );
      expect(context.openClawHistoryPrompt).toContain("limited follow-up on @current.txt");
      const sent = context.openClawHistoryPrompt?.replaceAll(" @a", " \\@a");
      const quoted = JSON.stringify(sent).replaceAll("'", "''''");
      expect(Buffer.byteLength(quoted)).toBeLessThan(padding || note ? 116_000 : 30_000);
    });
  });

  it("keeps a warm claude-cli binding when its managed stdio child is still live", async () => {
    await withAuthenticatedHistory("claude-cli", async (prepare) => {
      const { dir } = fixture.session;
      fixture.appendTranscript({
        id: "msg-warm-1",
        parentId: null,
        timestamp: new Date(1).toISOString(),
        message: makeUserMessage("earlier warm context", 1),
      });
      setCliBackendForPrepareTest({
        liveSession: true,
        reseedFromRawTranscriptWhenUncompacted: true,
      });
      const transcriptCheck = vi.fn(async () => false);
      const orphanCheck = vi.fn(async () => true);
      const getLiveSessionGeneration = vi.fn(() => "warm-live-generation");
      setCliRunnerPrepareTestDeps({
        claudeCliSessionTranscriptHasContent: transcriptCheck,
        claudeCliSessionTranscriptHasOrphanedToolUse: orphanCheck,
        getCliLiveSessionGeneration: getLiveSessionGeneration,
      });

      const context = await prepare({
        sessionKey: "agent:main:telegram:direct:peer",
        prompt: "warm follow-up",
        provider: "claude-cli",
        model: "opus",
        cliSessionBinding: { sessionId: "warm-claude-sid" },
        cliSessionId: "warm-claude-sid",
      });

      expect(getLiveSessionGeneration).toHaveBeenCalledWith({
        backendId: "claude-cli",
        agentId: "main",
        sessionId: "session-test",
        sessionKey: "agent:main:main",
      });
      expect(transcriptCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "warm-claude-sid",
          workspaceDir: dir,
        }),
      );
      expect(orphanCheck).not.toHaveBeenCalled();
      expect(context.reusableCliSession).toEqual({
        mode: "reuse",
        sessionId: "warm-claude-sid",
      });
      expect(context.params.agentId).toBe("main");
      expect(context.requiredClaudeLiveSessionGeneration).toBe("warm-live-generation");
      expect(context.openClawHistoryPrompt).toContain("earlier warm context");
      expect(context.openClawHistoryPrompt).toContain("warm follow-up");
    });
  });

  it("renders sandbox-readable CLI skills for the explicit global-session owner", async () => {
    const sessionKey = "global";
    const { dir } = fixture.session;
    const hostSkillDir = "/home/tzdai/.npm-global/lib/node_modules/openclaw/skills/gog";
    const hostSkillPath = `${hostSkillDir}/SKILL.md`;
    const materializedWorkspace = path.join(dir, "state", "sandbox-skills");
    const materializedSkillDir = path.join(materializedWorkspace, "skills", "gog");
    const materializedSkillPath = path.join(materializedSkillDir, "SKILL.md");
    fs.mkdirSync(materializedSkillDir, { recursive: true });
    fs.writeFileSync(
      materializedSkillPath,
      [
        "---",
        "name: gog",
        "description: Read Gmail safely.",
        "---",
        "",
        "Use the Gmail tools before answering mail questions.",
      ].join("\n"),
      "utf-8",
    );
    ensureSandboxWorkspaceForSessionMock.mockResolvedValue({
      workspaceDir: dir,
      containerWorkdir: "/workspace",
      skillsWorkspaceDir: materializedWorkspace,
      workspaceAccess: "rw",
    });

    const config: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { main: {}, worker: {} } },
    };
    const skillsSnapshot: SkillSnapshot = {
      prompt: [
        "<available_skills>",
        "  <skill>",
        "    <name>gog</name>",
        "    <description>Read Gmail safely.</description>",
        `    <location>${hostSkillPath}</location>`,
        "  </skill>",
        "</available_skills>",
      ].join("\n"),
      skills: [{ name: "gog" }],
      resolvedSkills: [
        {
          name: "gog",
          description: "Read Gmail safely.",
          filePath: hostSkillPath,
          baseDir: hostSkillDir,
          source: "openclaw-bundled",
          sourceInfo: {
            path: hostSkillPath,
            source: "openclaw-bundled",
            scope: "project",
            origin: "top-level",
            baseDir: hostSkillDir,
          },
          disableModelInvocation: false,
        },
      ],
    };
    const context = await fixture.prepare({
      config,
      sessionKey,
      agentId: "main",
      prompt: "are there any unread emails",
      skillsSnapshot,
    });

    expect(ensureSandboxWorkspaceForSessionMock).toHaveBeenCalledWith({
      config,
      agentId: "main",
      sessionKey,
      workspaceDir: dir,
      skillsSnapshot,
    });
    expect(context.systemPrompt).toContain(
      "/workspace/.openclaw/sandbox-skills/skills/gog/SKILL.md",
    );
    expect(context.systemPrompt).not.toContain(hostSkillPath);
    expect(context.systemPromptReport.skills.promptChars).toBeGreaterThan(0);
    expect(context.systemPromptReport.skills.entries).toEqual([
      { name: "gog", blockChars: expect.any(Number) },
    ]);
  });

  it("lazily rebuilds an unsafe modern skills snapshot for a non-sandbox CLI run", async () => {
    const { dir } = fixture.session;
    for (const name of ["cold-skill", "healthy-skill"]) {
      const skillDir = path.join(dir, "skills", name);
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(
        path.join(skillDir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name}\n---\n`,
        "utf-8",
      );
    }
    const snapshot = await buildSkillSnapshot(dir, {
      bundledSkillsDir: path.join(dir, "missing-bundled-skills"),
      managedSkillsDir: path.join(dir, "missing-managed-skills"),
    });
    setActiveDegradedSecretOwners([
      {
        ownerKind: "capability",
        ownerId: "skill:cold-skill",
        state: "unavailable",
        paths: ["skills.entries.cold-skill.apiKey"],
        refKeys: ["env:default:MISSING_SKILL_KEY"],
        reason: "secret provider failed",
      },
    ]);

    const context = await fixture.prepare({
      skillsSnapshot: {
        ...snapshot,
        prompt: `${snapshot.prompt}\n<available_skills></available_skills>`,
      },
    });

    expect(context.systemPrompt).not.toContain("cold-skill/SKILL.md");
    expect(context.systemPrompt).toContain("healthy-skill/SKILL.md");
  });

  it("isolates claimed native skills from later turns while cleaning each turn's MCP and auth", async () => {
    const { dir } = fixture.session;
    const skill = createWeatherSkillFixture(dir, true);
    const preparedExecutionCleanup = vi.fn(async () => undefined);
    const revokeMintedMcpLoopbackClientGrant = vi.fn(() => true);
    setCliBackendForPrepareTest({
      id: "claude-cli",
      pluginId: "anthropic",
      bundleMcp: true,
      prepareExecution: async () => ({ cleanup: preparedExecutionCleanup }),
    });
    setCliRunnerPrepareTestDeps({
      prepareClaudeCliSkillsPlugin,
      getActiveMcpLoopbackRuntime: vi.fn(createLoopbackRuntime),
      revokeMintedMcpLoopbackClientGrant,
    });

    const context = await fixture.prepare({
      provider: "claude-cli",
      model: "opus",
      skillsSnapshot: skill.snapshot,
      sessionKey: "agent:main:main",
      runId: "native-skill-turn-one",
    });
    const pluginDir = context.claudeSkillsPlugin.args[1];
    if (!pluginDir) {
      throw new Error("Expected materialized skill plugin");
    }
    const manifest = JSON.parse(
      fs.readFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), "utf8"),
    );
    expect(manifest).toMatchObject({ name: "openclaw-skills", skills: "./skills" });
    const skillPath = path.join(pluginDir, "skills", "weather", "SKILL.md");
    expect(fs.readFileSync(skillPath, "utf8")).toContain("Read forecast data before replying.");

    const releaseSkills = context.preparedBackend.claimLiveSessionResources?.();
    expect(releaseSkills).toEqual(expect.any(Function));
    expect(context.preparedBackend.claimLiveSessionResources?.()).toBeUndefined();
    try {
      await context.preparedBackend.cleanup?.();
      expect(fs.existsSync(skillPath)).toBe(true);
      expect(preparedExecutionCleanup).toHaveBeenCalledOnce();
      expect(revokeMintedMcpLoopbackClientGrant).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ token: "loopback-token" }),
      );

      const nextTurn = await fixture.prepare({
        provider: "claude-cli",
        model: "opus",
        skillsSnapshot: skill.snapshot,
        sessionKey: "agent:main:main",
        runId: "native-skill-turn-two",
      });
      const unusedPluginDir = nextTurn.claudeSkillsPlugin.args[1];
      expect(unusedPluginDir).toEqual(expect.any(String));
      expect(unusedPluginDir).not.toBe(pluginDir);
      expect(fs.existsSync(unusedPluginDir ?? "")).toBe(true);

      await nextTurn.preparedBackend.cleanup?.();
      expect(fs.existsSync(unusedPluginDir ?? "")).toBe(false);
      expect(fs.existsSync(skillPath)).toBe(true);
      expect(preparedExecutionCleanup).toHaveBeenCalledTimes(2);
      expect(revokeMintedMcpLoopbackClientGrant).toHaveBeenCalledTimes(2);
    } finally {
      await releaseSkills?.();
    }
    expect(fs.existsSync(pluginDir)).toBe(false);
  });

  it.for(["empty", "raw", "compacted", "blocked", "cancelled", "foreign-maintenance"] as const)(
    "isolates %s caller memory through outer normalization and real CLI execution",
    (scenario, { signal }) =>
      fixture.run(async () => {
        const { dir, sessionTarget: fixtureTarget } = fixture.session;
        const sessionTarget = fixtureTarget;
        const durable = SessionManager.open(fixtureTarget, dir);
        const retained = durable.appendMessage(makeUserMessage("BORROWED_RETAINED", 1));
        durable.appendCompaction("BORROWED_SUMMARY", retained, 1000);
        durable.appendMessage({ role: "user", content: "BORROWED_TAIL", timestamp: 2 });
        durable.flushPendingPersistence();
        const eventsBefore = loadTranscriptEventsSync(fixtureTarget);
        const entryBefore = loadSessionEntryReadOnly(fixtureTarget);
        const sessionManager = SessionManager.inMemory(dir);
        if (scenario === "raw" || scenario === "compacted") {
          const kept = sessionManager.appendMessage(makeUserMessage("OWNED_RETAINED", 1));
          if (scenario === "compacted") {
            sessionManager.appendCompaction("OWNED_SUMMARY", kept, 1000);
          }
          sessionManager.appendMessage({ role: "user", content: "OWNED_TAIL", timestamp: 2 });
        }
        const memoryBefore = structuredClone(sessionManager.getEntries());
        const outgoing: CliBackendExecuteContextV2[] = [];
        const cleanup = vi.fn(async () => undefined);
        const abortController = new AbortController();
        const backend: CliBackendPlugin = {
          ...buildDefaultTestCliBackend(),
          subscriptionAuthDispatch: true,
          nativeToolMode: "selectable",
          toolAvailabilityEnforcement: "execution-args",
          resolveExecutionArgs: ({ baseArgs }) => [...baseArgs],
          autoSelectAuthProfile: false,
          config: {
            ...createJsonlStdinBackendConfig("/bin/echo"),
            args: [],
            resumeArgs: ["--resume", "{sessionId}"],
            reseedFromRawTranscriptWhenUncompacted: true,
          },
          prepareExecution: async () => ({
            cleanup,
            async *executeV2(input) {
              outgoing.push(input);
              if (scenario === "cancelled") {
                abortController.abort();
                throw new Error("synthetic cancellation");
              }
              yield {
                type: "result",
                subtype: "success",
                result: "owned answer",
                session_id: "native-owned",
              };
            },
          }),
        };
        const builder = installTestPluginRegistry();
        builder.registry.cliBackends.push({ backend, pluginId: "test-cli-plugin", source: "test" });
        setRawCliBackendForPrepareTest({ ...backend, pluginId: "test-cli-plugin" });
        const engineId = `cli-memory-${scenario}`;
        const bootstrap = vi.fn<NonNullable<ContextEngine["bootstrap"]>>(async () => ({
          bootstrapped: true,
        }));
        const afterTurn = vi.fn<NonNullable<ContextEngine["afterTurn"]>>(async () => undefined);
        const maintain = vi.fn<NonNullable<ContextEngine["maintain"]>>(async () => ({
          changed: false,
          bytesFreed: 0,
          rewrittenEntries: 0,
        }));
        await registerTestContextEngine(engineId, () => ({
          info: { id: engineId, name: "Caller memory test" },
          ingest: async () => ({ ingested: true }),
          assemble: async ({ messages }) => ({ messages, estimatedTokens: 0 }),
          compact: async () => ({ ok: true, compacted: false }),
          bootstrap,
          afterTurn,
          maintain,
        }));
        signal.throwIfAborted();
        const runBeforePromptBuild = vi.fn(async (_event: { messages: unknown[] }) => undefined);
        const runBeforeAgentRun = vi.fn(async () =>
          scenario === "blocked"
            ? {
                decision: {
                  outcome: "block",
                  reason: "private synthetic reason",
                  message: "synthetic block",
                },
                pluginId: "owner-test",
              }
            : undefined,
        );
        mockGetGlobalHookRunner.mockReturnValue({
          hasHooks: (name: string) => name === "before_prompt_build" || name === "before_agent_run",
          runBeforePromptBuild,
          runBeforeAgentRun,
        } as never);
        const { runEmbeddedAgent: runEmbeddedAgentImpl } =
          await import("../embedded-agent-runner/run.js");
        signal.throwIfAborted();
        const runEmbeddedAgent = wrapRunWithTestPreparedAdmission(runEmbeddedAgentImpl);
        const runId = `memory-cli-${scenario}`;
        const maintenance = await import("../embedded-agent-runner/context-engine-maintenance.js");
        const coordinator = await import("../session-maintenance/coordinator.js");
        const releaseMaintenance = createDeferred();
        const maintenanceStarted = createDeferred();
        const borrowedWait = createDeferred();
        let maintenanceJoined: Promise<void> | undefined;
        let waitSpy: MockInstance<typeof coordinator.waitForSessionMaintenance> | undefined;
        if (scenario === "foreign-maintenance") {
          await maintenance.runContextEngineMaintenance({
            contextEngine: {
              info: {
                id: "foreign-maintenance",
                name: "Foreign durable maintenance",
                turnMaintenanceMode: "background",
              },
              ingest: async () => ({ ingested: true }),
              assemble: async ({ messages }) => ({ messages, estimatedTokens: 0 }),
              compact: async () => ({ ok: true, compacted: false }),
              maintain: async () => {
                maintenanceStarted.resolve();
                await releaseMaintenance.promise;
                return { changed: false, bytesFreed: 0, rewrittenEntries: 0 };
              },
            },
            sessionId: fixtureTarget.sessionId,
            sessionKey: fixtureTarget.sessionKey,
            sessionTarget: fixtureTarget,
            sessionFile: fixtureTarget.sessionKey,
            reason: "turn",
            config: {},
            onDeferredMaintenance: (promise) => {
              maintenanceJoined = promise;
            },
          });
          await maintenanceStarted.promise;
          const wait = coordinator.waitForSessionMaintenance;
          waitSpy = vi.spyOn(coordinator, "waitForSessionMaintenance").mockImplementation((key) => {
            borrowedWait.resolve();
            return wait(key);
          });
        }
        let run: ReturnType<typeof runEmbeddedAgent> | undefined;
        try {
          run = runEmbeddedAgent({
            sessionId: sessionTarget.sessionId,
            sessionKey: sessionTarget.sessionKey,
            sessionTarget: {
              ...sessionTarget,
              expectedLifecycleRevision: "borrowed-revision",
              expectedWriterRunId: "borrowed-writer",
            },
            sessionFile: sessionTarget.sessionKey,
            sessionManager,
            sessionPersistence: "detached",
            agentId: "main",
            workspaceDir: dir,
            config: { plugins: { slots: { contextEngine: engineId } } },
            prompt: "owned next ask",
            provider: "test-cli",
            model: "test-model",
            runId,
            timeoutMs: 1000,
            abortSignal: AbortSignal.any([abortController.signal, signal]),
            cliBackendDispatch: "subscription-auth",
            toolsAllow: ["read"],
          });
          if (scenario === "foreign-maintenance") {
            const outcome = await Promise.race([
              run.then(() => "completed"),
              borrowedWait.promise.then(() => "borrowed-wait"),
            ]);
            expect(outcome).toBe("completed");
            expect(waitSpy).not.toHaveBeenCalled();
          }
          if (scenario === "cancelled") {
            await expect(run).rejects.toThrow();
          } else {
            const result = await run;
            expect(result.payloads?.[0]?.text).toContain(
              scenario === "blocked" ? "synthetic block" : "owned answer",
            );
            expect(result.meta.agentMeta?.cliSessionBinding).toBeUndefined();
          }
          expect(cleanup).toHaveBeenCalledOnce();
          expect(runBeforePromptBuild).toHaveBeenCalledOnce();
          expect(JSON.stringify(runBeforePromptBuild.mock.calls)).not.toContain("BORROWED_");
          expect(loadTranscriptEventsSync(fixtureTarget)).toEqual(eventsBefore);
          expect(loadSessionEntryReadOnly(fixtureTarget)).toEqual(entryBefore);
          for (const input of [
            ...bootstrap.mock.calls.map(([event]) => event),
            ...afterTurn.mock.calls.map(([event]) => event),
            ...maintain.mock.calls.map(([event]) => event),
          ]) {
            expect(input.sessionTarget).toBeUndefined();
            expect(input.sessionFile).toBe(`in-memory:${sessionManager.getSessionId()}`);
            expect(input.runtimeContext?.sessionTarget).toBeUndefined();
          }
          if (scenario === "raw" || scenario === "compacted") {
            expect(bootstrap).toHaveBeenCalledOnce();
            const finalized = afterTurn.mock.calls[0]?.[0];
            expect(finalized?.prePromptMessageCount).toBe(scenario === "compacted" ? 3 : 2);
            expect(JSON.stringify(finalized?.messages)).toContain("OWNED_RETAINED");
            expect(JSON.stringify(finalized?.messages)).toContain("OWNED_TAIL");
            expect(JSON.stringify(finalized?.messages)).not.toContain("BORROWED_");
          } else {
            expect(bootstrap).not.toHaveBeenCalled();
          }
          if (scenario === "blocked") {
            expect(outgoing).toHaveLength(0);
            expect(JSON.stringify(sessionManager.getEntries())).toContain("synthetic block");
            expect(JSON.stringify(sessionManager.getEntries())).not.toContain(
              "private synthetic reason",
            );
          } else {
            expect(outgoing).toHaveLength(1);
            expect(outgoing[0]?.prompt).not.toContain("BORROWED_");
            expect(outgoing[0]?.useResume).toBe(false);
            expect(sessionManager.getEntries()).toEqual(memoryBefore);
            if (scenario === "raw" || scenario === "compacted") {
              expect(outgoing[0]?.prompt).toContain("OWNED_RETAINED");
              expect(outgoing[0]?.prompt).toContain("OWNED_TAIL");
              if (scenario === "compacted") {
                expect(outgoing[0]?.prompt).toContain("OWNED_SUMMARY");
              }
            } else {
              expect(outgoing[0]?.prompt).toBe("owned next ask");
            }
          }
          if (scenario === "raw") {
            const context = await fixture.prepare({
              sessionManager,
              cliSessionBinding: { sessionId: "native-owned", cwdHash: hashCliSessionText(dir) },
            });
            expect(context.openClawHistoryPrompt).toContain("OWNED_RETAINED");
            const { runPreparedCliAgent } = await import("../cli-runner.js");
            await withTestRunAdmission(context.params, (admittedRunContext) =>
              runPreparedCliAgent({
                ...context,
                params: { ...context.params, admittedRunContext },
              }),
            );
            expect(outgoing.at(-1)).toMatchObject({
              useResume: true,
              sessionId: "native-owned",
              prompt: "latest ask",
            });
            expect(sessionManager.getEntries()).toEqual(memoryBefore);
          }
        } finally {
          releaseMaintenance.resolve();
          await maintenanceJoined;
          await run?.catch(() => undefined);
          waitSpy?.mockRestore();
        }
      }),
  );

  it.each([
    {
      name: "uses the plan-safe Claude CLI cap before mapping canonical models to CLI aliases",
      provider: "claude-cli",
      model: "claude-opus-4-8",
      modelAliases: { "claude-opus-4-8": "opus" },
      marker: "RESEED_ALIAS_SUMMARY_MARKER_KEEP",
      padding: 40_000,
      expectsTruncation: false,
    },
    {
      name: "keeps the default reseed history cap for non-Claude CLI backends",
      provider: "test-cli",
      model: "test-model",
      marker: "RESEED_SUMMARY_MARKER_DEFAULT",
      padding: 20_000,
      expectsTruncation: true,
    },
  ])("$name", async (testCase) => {
    await withAuthenticatedHistory(testCase.provider, async (prepare) => {
      const { dir, sessionTarget } = fixture.session;
      if (testCase.provider === "claude-cli") {
        setCliBackendForPrepareTest({ modelAliases: testCase.modelAliases });
      }
      const manager = SessionManager.open(sessionTarget, dir);
      const firstKeptEntryId = manager.appendMessage(makeUserMessage("RESEED_RETAINED_PREFIX", 1));
      manager.appendCompaction(
        `${testCase.marker} ${"x".repeat(testCase.padding)}`,
        firstKeptEntryId,
        100_000,
      );
      manager.flushPendingPersistence();

      const context = await prepare({
        provider: testCase.provider,
        model: testCase.model,
      });

      expect(context.openClawHistoryPrompt).toBeDefined();
      expect(context.openClawHistoryPrompt).toContain("RESEED_RETAINED_PREFIX");
      if (testCase.expectsTruncation) {
        expect(context.openClawHistoryPrompt).toContain("OpenClaw reseed history truncated");
      } else {
        expect(context.openClawHistoryPrompt).toContain(testCase.marker);
        expect(context.openClawHistoryPrompt).not.toContain("OpenClaw reseed history truncated");
      }
    });
  });
});
