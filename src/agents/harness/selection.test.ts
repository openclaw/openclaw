import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { Model } from "openclaw/plugin-sdk/llm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../../config/config.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  listSessionPendingInputs,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import { OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST } from "../../context-engine/host-compat.js";
import type { ContextEngine } from "../../context-engine/types.js";
import type { GatewayRequestContext } from "../../gateway/server-methods/types.js";
import {
  resetAgentRunRegistryForTest,
  rotateAgentRunRegistryLifecycleGeneration,
} from "../../infra/agent-run-registry.js";
import { sha256HexPrefixCore } from "../../infra/crypto-digest.js";
import { enableTurnObjectCensus, readTurnObjectCensus } from "../../infra/turn-object-census.js";
import { createOpenClawCodingTools } from "../../plugin-sdk/agent-harness.js";
import { createPluginRecord } from "../../plugins/loader-records.js";
import { getActivePluginRegistry } from "../../plugins/runtime.js";
import {
  bindGatewayContextResolver,
  clearGatewayContextResolver,
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { createEmptyPluginSetupRegistry } from "../../plugins/setup-registry.test-support.js";
import { mintSecretSentinel } from "../../secrets/sentinel.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { closeOpenClawAgentDatabasesAsync } from "../../state/openclaw-agent-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { loadSqliteTrajectoryRuntimeEvents } from "../../trajectory/runtime-store.sqlite.js";
import { createTrajectoryRuntimeRecorder } from "../../trajectory/runtime.js";
import {
  createOperationalRunInstanceRef,
  prepareAgentRunAdmission,
  type AdmittedRunContext,
  type PreparedAgentRunAdmission,
} from "../admitted-run-context.js";
import { isHostScopedAgentToolActive } from "../agent-tools.ring-zero-context.js";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
} from "../auth-profiles/credential-fixtures.test-support.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import {
  createModelGenerationFixture,
  publishCurrentModelGeneration,
  resetModelGenerationFixtureState,
} from "../embedded-agent-runner/model.generation-scope.test-support.js";
import type {
  EmbeddedRunAttemptParams,
  EmbeddedRunAttemptResult,
} from "../embedded-agent-runner/run/types.js";
import {
  clearTestEmbeddedRun as clearActiveEmbeddedRun,
  registerTestEmbeddedRun as setActiveEmbeddedRun,
  createEmbeddedRunHandle,
  steerTestSessionTurn,
} from "../embedded-agent-runner/runs.test-support.js";
import { configFor, createPlatformAuthRoute } from "../model-auth.fixtures.test-support.js";
import * as pluginTools from "../openclaw-plugin-tools.js";
import { createAgentRunRestartAbortError } from "../run-termination.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import { createStubTool } from "../test-helpers/agent-tool-stubs.js";
import {
  createOpenClawOnlyToolConstructionPlan,
  createPluginOnlyToolConstructionPlan,
} from "../test-helpers/tool-construction-plan.js";
import { createZeroUsageFixture } from "../test-helpers/usage-fixtures.js";
import { attachToolAllowlistIntersection } from "../tool-policy.js";
import {
  captureGatewayForkRequester,
  getGatewayToolCallerIdentity,
} from "../tools/gateway-caller-context.js";
import { callGatewayTool } from "../tools/gateway.js";
import type { SystemAgentToolOptions } from "../tools/system-agent-tool.js";
import { assembleHarnessContextEngine } from "./context-engine-lifecycle.js";
import { createContextEngineRequiringAssembly } from "./context-engine-lifecycle.test-support.js";
import type { ContextEngineLogicalTurnLease } from "./context-engine-logical-turn.js";
import { createTurnLease } from "./context-engine-turn.test-support.js";
import { prepareAgentHarnessNativeToolPolicies } from "./execution-environment.js";
import { testTool } from "./host-capability.shard.test-support.js";
import { resolveAgentHarnessPolicy } from "./policy.js";
import {
  clearAgentHarnesses,
  getRegisteredAgentHarness,
  registerAgentHarness,
} from "./registry.js";
import { ensureSelectedAgentHarnessPlugin } from "./runtime-plugin.js";
import { registerSelectionContextCases } from "./selection.context.cases.js";
import {
  resolveAvailableAgentHarnessPolicy,
  runAgentHarnessAttempt,
  runAgentHarnessSettledTurnFinalization,
  selectAgentHarness,
  selectAgentHarnessForPreparedModelProviders,
} from "./selection.js";
import { registerSelectionQueueInputCases } from "./selection.queue-input.cases.js";
import {
  createHarnessAttemptParams,
  createAttemptResult,
  createHarnessCompactionFixture,
  privateHarnessParamCases,
  withOwnedHarnessGeneration,
} from "./selection.test-support.js";
import { buildAgentHarnessSupportContext } from "./support.js";
import type {
  AgentHarness,
  AgentHarnessV3,
  AgentHarnessAttemptParamsV3,
  AgentHarnessCompactResult,
} from "./types.js";

const agentRunAttempt = vi.fn<AgentHarness["runAttempt"]>(async () =>
  createAttemptResult("openclaw"),
);
const compactAuthMocks = vi.hoisted(() => ({
  ensureAuthProfileStore: vi.fn(),
  ensureAuthProfileStoreWithoutExternalProfiles: vi.fn(),
  getApiKeyForModelCore: vi.fn(),
  prepareAgentRuntimeAuth: vi.fn(),
  resolveModelAsync: vi.fn(),
}));
const providerOwnerMocks = vi.hoisted(() => ({
  resolveProviderRefOwnership: vi.fn(),
}));
const contextEngineTurnAttemptMocks = vi.hoisted(() => ({
  drainPendingContextEngineTurnsBeforeRun: vi.fn(async (_params: unknown) => {}),
}));
const builtInHarnesses = vi.hoisted(() => new WeakSet<object>());

function createTranscriptRecorder(
  admission: ReturnType<typeof createTranscriptAnchor> & {
    logicalTurnId: string;
    role: "user";
  },
): UserTurnTranscriptRecorder {
  const message = { role: "user" as const, content: "hello", timestamp: 1 };
  return {
    message,
    resolveMessage: async () => message,
    getAdmissionReceipt: () => admission,
    markRuntimePersistencePending: () => {},
    markRuntimePersisted: () => {},
    markBlocked: () => {},
    hasPersisted: () => true,
    isBlocked: () => false,
    hasRuntimePersistencePending: () => false,
    waitForRuntimePersistence: async () => {},
    persistApproved: async () => undefined,
    persistBlocked: async () => undefined,
    persistFallback: async () => undefined,
  };
}

vi.mock("./builtin-openclaw.js", () => ({
  createOpenClawAgentHarness: (): AgentHarness => {
    const harness: AgentHarness = {
      id: "openclaw",
      label: "OpenClaw embedded agent",
      contextEngineHostCapabilities: OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST.capabilities,
      supports: () => ({ supported: true, priority: 0 }),
      runAttempt: agentRunAttempt,
    };
    builtInHarnesses.add(harness);
    return harness;
  },
  isBuiltInOpenClawAgentHarness: (harness: AgentHarness) => builtInHarnesses.has(harness),
}));
vi.mock("../model-auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-auth.js")>()),
  applySecretRefHeaderSentinels: (model: unknown) => model,
  ensureAuthProfileStore: compactAuthMocks.ensureAuthProfileStore,
  ensureAuthProfileStoreWithoutExternalProfiles:
    compactAuthMocks.ensureAuthProfileStoreWithoutExternalProfiles,
  getApiKeyForModelCore: compactAuthMocks.getApiKeyForModelCore,
}));
vi.mock("../embedded-agent-runner/model.js", () => ({
  resolveModelAsync: compactAuthMocks.resolveModelAsync,
}));
vi.mock("../runtime-plan/prepare-auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../runtime-plan/prepare-auth.js")>();
  compactAuthMocks.prepareAgentRuntimeAuth.mockImplementation(actual.prepareAgentRuntimeAuth);
  return {
    ...actual,
    prepareAgentRuntimeAuth: compactAuthMocks.prepareAgentRuntimeAuth,
  };
});
vi.mock("../../plugins/providers.js", () => ({
  resolveProviderRefOwnership: providerOwnerMocks.resolveProviderRefOwnership,
}));
vi.mock("./context-engine-turn-attempt.js", () => ({
  drainPendingContextEngineTurnsBeforeRun:
    contextEngineTurnAttemptMocks.drainPendingContextEngineTurnsBeforeRun,
}));
vi.mock("../tools/gateway.js", () => ({ callGatewayTool: vi.fn() }));

const mockCallGatewayTool = vi.mocked(callGatewayTool);

const originalRuntime = process.env.OPENCLAW_AGENT_RUNTIME;
const trajectoryTempDirs = createTempDirTracker();
let generationState: OpenClawTestState;
let selectionAdmission: PreparedAgentRunAdmission;
let selectionAdmittedRunContext: AdmittedRunContext;

beforeEach(async () => {
  generationState = await createOpenClawTestState({
    label: "harness-model-generation",
    applyEnv: false,
  });
  resetAgentRunRegistryForTest();
  resetModelGenerationFixtureState();
  selectionAdmission = prepareAgentRunAdmission({
    cfg: {},
    facts: {
      runId: "run-1",
      agentId: "main",
      ingress: { kind: "system", boundary: "harness-selection-test", state: "present" },
    },
    operationalRunInstance: createOperationalRunInstanceRef("run-1"),
  });
  selectionAdmittedRunContext = await selectionAdmission.admit(
    "plugin-harness",
    "harness-selection-test",
  );
  clearAgentHarnesses();
  compactAuthMocks.ensureAuthProfileStore.mockReturnValue({ version: 1, profiles: {} });
  compactAuthMocks.ensureAuthProfileStoreWithoutExternalProfiles.mockReturnValue(
    createAuthProfileStoreFixture({}),
  );
  compactAuthMocks.resolveModelAsync.mockResolvedValue({
    model: { id: "gpt-5.5", provider: "openai" },
  });
  compactAuthMocks.getApiKeyForModelCore.mockResolvedValue({ apiKey: "test-key" });
  providerOwnerMocks.resolveProviderRefOwnership.mockReset();
  providerOwnerMocks.resolveProviderRefOwnership.mockReturnValue({ status: "unowned" });
  contextEngineTurnAttemptMocks.drainPendingContextEngineTurnsBeforeRun
    .mockReset()
    .mockResolvedValue(undefined);
  mockCallGatewayTool.mockReset();
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupRegistry: () => createEmptyPluginSetupRegistry(),
    resolveRuntimeCliBackends: () => [
      {
        id: "claude-cli",
        modelProvider: "anthropic",
        pluginId: "anthropic",
        config: { command: "claude" },
      },
      {
        id: "google-gemini-cli",
        modelProvider: "google",
        pluginId: "google",
        config: { command: "gemini" },
      },
    ],
  });
});

afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  vi.unstubAllEnvs();
  await closeStateDatabaseForTest();
  trajectoryTempDirs.cleanup();
  selectionAdmission.close();
  resetAgentRunRegistryForTest();
  clearAgentHarnesses();
  resetModelGenerationFixtureState();
  cliBackendsTesting.resetDepsForTest();
  agentRunAttempt.mockClear();
  compactAuthMocks.prepareAgentRuntimeAuth.mockClear();
  compactAuthMocks.resolveModelAsync.mockReset();
  compactAuthMocks.getApiKeyForModelCore.mockReset();
  compactAuthMocks.ensureAuthProfileStore.mockReset();
  compactAuthMocks.ensureAuthProfileStoreWithoutExternalProfiles.mockReset();
  providerOwnerMocks.resolveProviderRefOwnership.mockReset();
  contextEngineTurnAttemptMocks.drainPendingContextEngineTurnsBeforeRun.mockReset();
  if (originalRuntime == null) {
    delete process.env.OPENCLAW_AGENT_RUNTIME;
  } else {
    process.env.OPENCLAW_AGENT_RUNTIME = originalRuntime;
  }
  await generationState.cleanup();
});

function createAttemptParams(config?: OpenClawConfig): EmbeddedRunAttemptParams {
  return createHarnessAttemptParams(selectionAdmittedRunContext, config);
}

function createTranscriptAnchor(
  entryId: string,
  rawSeq: number,
  activeMessagePosition: number,
): TranscriptEntryAnchor {
  return {
    agentId: "main",
    sessionId: "session-1",
    sessionKey: "agent:main:session-1",
    storePath: "/tmp/openclaw-agent.sqlite",
    generation: "generation-1",
    entryId,
    effectiveParentId: rawSeq === 1 ? null : "user-1",
    rawSeq,
    activeMessagePosition,
  };
}

function registerHarness(overrides: Partial<AgentHarness> = {}) {
  const id = overrides.id ?? "codex";
  const harness: AgentHarness = {
    id,
    label: id,
    supports: () => ({ supported: true, priority: 100 }),
    runAttempt: async () => createAttemptResult(id),
    ...overrides,
  };
  registerAgentHarness(harness, { ownerPluginId: id });
  return harness;
}

function registerFailingCodexHarness(): void {
  registerHarness({
    id: "codex",
    label: "Failing Codex",
    supports: (ctx) =>
      ctx.provider === "codex" ? { supported: true, priority: 100 } : { supported: false },
    runAttempt: vi.fn(async () => {
      throw new Error("codex startup failed");
    }),
  });
}

function registerSuccessfulCodexHarness(): void {
  registerHarness({
    supports: (ctx) =>
      ctx.provider === "codex" || ctx.provider === "openai"
        ? { supported: true, priority: 100 }
        : { supported: false },
    runAttempt: vi.fn(async () => createAttemptResult("codex")),
  });
}

function groupSenderDenyAllConfig(): OpenClawConfig {
  return {
    channels: {
      telegram: {
        groups: {
          "test-deny-room": {
            toolsBySender: {
              "id:test-denied-sender": { deny: ["*"] },
            },
          },
        },
      },
    },
  } as OpenClawConfig;
}

function groupDenyAllConfig(): OpenClawConfig {
  return {
    channels: {
      telegram: {
        groups: {
          "test-deny-room": {
            tools: { deny: ["*"] },
          },
        },
      },
    },
  } as OpenClawConfig;
}

function providerRuntimeConfig(provider: string, runtime: string): OpenClawConfig {
  return configFor(provider, "https://api.openai.com/v1", {
    agentRuntime: { id: runtime },
  });
}

function agentModelRuntimeConfig(
  modelRef: string,
  runtime: string,
  agentId?: string,
): OpenClawConfig {
  if (agentId) {
    return {
      agents: {
        entries: {
          main: {},
          [agentId]: { models: { [modelRef]: { agentRuntime: { id: runtime } } } },
        },
      },
    } as OpenClawConfig;
  }
  return {
    agents: {
      defaults: {
        models: {
          [modelRef]: { agentRuntime: { id: runtime } },
        },
      },
    },
  } as OpenClawConfig;
}

const maybeCompactAgentHarnessSession = createHarnessCompactionFixture(() => ({
  state: generationState,
  admittedRunContext: selectionAdmittedRunContext,
}));

type CompactSessionParams = Parameters<typeof maybeCompactAgentHarnessSession>[0];

const OPENAI_PLATFORM_ROUTE = createPlatformAuthRoute();

const OPENAI_CHATGPT_ROUTE = {
  provider: "openai",
  modelId: "gpt-5.5",
  api: "openai-chatgpt-responses",
  baseUrl: "https://chatgpt.com/backend-api/codex",
  authRequirement: "subscription",
  requestTransportOverrides: "none",
} as const;

function compactSession(
  overrides: Partial<CompactSessionParams> = {},
  options: Parameters<typeof maybeCompactAgentHarnessSession>[1] = {},
) {
  return maybeCompactAgentHarnessSession(
    {
      sessionId: "session-1",
      sessionKey: "agent:main:main",
      sessionFile: "/tmp/session.jsonl",
      workspaceDir: "/tmp/workspace",
      provider: "openai",
      model: "gpt-5.5",
      ...overrides,
    },
    options,
  );
}

function registerTestCompactor(
  options: {
    id?: string;
    provider?: string;
    authBootstrap?: AgentHarness["authBootstrap"];
    supports?: AgentHarness["supports"];
    result?: AgentHarnessCompactResult;
  } = {},
) {
  const id = options.id ?? "codex";
  const provider = options.provider ?? "openai";
  const compact = vi.fn<NonNullable<AgentHarness["compact"]>>(
    async () => options.result ?? { ok: true, compacted: false },
  );
  registerHarness({
    id,
    label: id,
    supports:
      options.supports ??
      ((ctx) =>
        ctx.provider === provider ? { supported: true, priority: 100 } : { supported: false }),
    runAttempt: vi.fn(async () => createAttemptResult(id)),
    compact,
    ...(options.authBootstrap ? { authBootstrap: options.authBootstrap } : {}),
  });
  return compact;
}

describe("runAgentHarnessAttempt", () => {
  it.each(["native", "missing", "host"] as const)(
    "admits V3 omission only for captured %s ownership",
    async (ownership) => {
      const execute = vi.fn(async (attempt: AgentHarnessAttemptParamsV3) => {
        expect(attempt.thinkLevel).toBeUndefined();
        attempt.hostCapabilities.assertActive();
        return createAttemptResult("native-v3");
      });
      const harness: AgentHarnessV3 = {
        id: "codex",
        label: "Native V3 fixture",
        attemptContractVersion: 3,
        supports: () => ({ supported: true }),
        runAttempt: execute,
      };
      registerAgentHarness(harness, { ownerPluginId: "codex" });
      const registered = getRegisteredAgentHarness("codex");
      if (!registered) {
        throw new Error("Expected the registered V3 harness");
      }
      const { thinkLevel: _level, ...base } = createAttemptParams(
        providerRuntimeConfig("codex", "codex"),
      );
      const params = {
        ...base,
        expectedSessionRuntimeOwnership: { model: "native" as const, auth: "native" as const },
      };
      const assertCurrent = vi.fn(async () => {});
      const pending = runAgentHarnessAttempt(
        params,
        ownership === "missing"
          ? undefined
          : ownership === "native"
            ? { harness: registered.harness, auth: "native", assertCurrent }
            : {
                harness: registered.harness,
                auth: "host",
                modelRef: { provider: params.provider, model: params.modelId },
                assertCurrent,
              },
      );
      if (ownership === "native") {
        await expect(pending).resolves.toMatchObject({ sessionIdUsed: "native-v3" });
        expect(execute).toHaveBeenCalledOnce();
        expect(assertCurrent).toHaveBeenCalled();
      } else {
        await expect(pending).rejects.toThrow(
          "Thinking omission requires the captured native V3 harness",
        );
        expect(execute).not.toHaveBeenCalled();
      }
    },
  );

  registerSelectionContextCases({
    createAttemptParams,
    registerHarness,
    agentRunAttempt,
    createBuiltInAttemptParams: () =>
      createAttemptParams(providerRuntimeConfig("codex", "openclaw")),
  });
  registerSelectionQueueInputCases({ createAttemptParams });

  it.each(["close", "abort", "lifecycle replacement"] as const)(
    "revokes retained settled-turn callbacks after %s",
    async (revocation) => {
      const controller = new AbortController();
      const params = { ...createAttemptParams(), abortSignal: controller.signal };
      const context = { source: "harness" as const, data: "captured while active" };
      const capture = vi.fn(async () => context);
      const observeDelivery = vi.fn();
      params.onSettledTurn = async (settled, captureContext) => {
        observeDelivery();
        settled.settledTurnFinalizationContext = await captureContext();
      };
      let retained!: NonNullable<EmbeddedRunAttemptParams["onSettledTurn"]>;
      registerHarness({
        runAttempt: async (attempt) => {
          retained = attempt.onSettledTurn!;
          const settled = createAttemptResult("native");
          await retained(settled, capture);
          expect(settled.settledTurnFinalizationContext).toEqual(context);
          if (revocation === "abort") {
            controller.abort(new Error("attempt aborted"));
          } else if (revocation === "lifecycle replacement") {
            rotateAgentRunRegistryLifecycleGeneration();
          }
          if (revocation !== "close") {
            await expect(retained(settled, capture)).rejects.toThrow(
              /no longer active|attempt aborted/,
            );
          }
          return settled;
        },
      });

      const result = await runAgentHarnessAttempt(params);
      const lateCapture = vi.fn(async () => ({ source: "unavailable" as const }));
      await expect(retained(result, lateCapture)).rejects.toThrow(
        /no longer active|attempt aborted/,
      );
      expect(observeDelivery).toHaveBeenCalledOnce();
      expect(capture).toHaveBeenCalledOnce();
      expect(lateCapture).not.toHaveBeenCalled();
      expect(result.settledTurnFinalizationContext).toEqual(context);
    },
  );

  it.each(["close", "abort", "lifecycle replacement"] as const)(
    "rejects unawaited settled-turn capture after %s",
    async (revocation) => {
      const controller = new AbortController();
      const params = { ...createAttemptParams(), abortSignal: controller.signal };
      const captureStarted = createDeferredCore();
      const captured =
        createDeferredCore<EmbeddedRunAttemptResult["settledTurnFinalizationContext"]>();
      const settled = createAttemptResult("native");
      params.onSettledTurn = async (attempt, captureContext) => {
        attempt.settledTurnFinalizationContext = await captureContext();
      };
      let pending!: Promise<void>;
      registerHarness({
        runAttempt: async (attempt) => {
          pending = attempt.onSettledTurn!(settled, async () => {
            captureStarted.resolve();
            return captured.promise;
          });
          await captureStarted.promise;
          if (revocation === "abort") {
            controller.abort(new Error("attempt aborted"));
          } else if (revocation === "lifecycle replacement") {
            rotateAgentRunRegistryLifecycleGeneration();
          }
          return settled;
        },
      });

      const result = await runAgentHarnessAttempt(params);
      captured.resolve({ source: "harness", data: "late capture" });
      await expect(pending).rejects.toThrow(/no longer active|attempt aborted/);
      expect(settled.settledTurnFinalizationContext).toBeUndefined();
      expect(result.settledTurnFinalizationContext).toBeUndefined();
    },
  );

  it.each(["workspace", "explicit cwd"] as const)(
    "binds native provenance to staged input before dispatch and preserves it on a suppressed retry (%s)",
    async (directorySource) => {
      const root = trajectoryTempDirs.make("openclaw-harness-staged-annotation-");
      const workspaceDir = path.join(root, "workspace");
      const cwd = directorySource === "explicit cwd" ? path.join(root, "worktree") : undefined;
      const target = {
        agentId: "main",
        sessionId: "session-1",
        sessionKey: "agent:main:session-1",
        storePath: path.join(root, "agents", "main", "sessions", "sessions.json"),
      };
      await replaceSessionEntry(target, {
        sessionId: target.sessionId,
        updatedAt: 1,
        activeWriterRunId: "run-1",
      });
      const recorder = createUserTurnTranscriptRecorder({
        input: { text: "hello", idempotencyKey: "run-1:user", timestamp: 1 },
        target: { ...target, sessionEntry: undefined },
      });
      expect(await recorder.stageApproved?.({ runId: "run-1", assertCurrent: () => {} })).toBe(
        true,
      );
      expect(recorder.getAdmissionReceipt()).toBeUndefined();
      const annotation = {
        mirrorIdentity: "native-turn:prompt",
        upstreamUserText: "native prompt",
        mirrorOrigin: "native-harness",
        mirrorSourceFingerprint: sha256HexPrefixCore(
          JSON.stringify({ role: "user", content: "hello", upstreamUserText: "native prompt" }),
          32,
        ),
      };
      registerHarness({
        id: "native",
        label: "Native",
        supports: () => ({ supported: true, priority: 100 }),
        runAttempt: async (attempt) => {
          expect((await loadTranscriptEvents(target))[0]).toMatchObject({
            type: "session",
            cwd: cwd ?? workspaceDir,
          });
          const { tool } = testTool(
            vi.fn(async () => ({
              content: [],
              details: captureGatewayForkRequester(target.sessionKey, target.agentId) ?? {},
            })),
          );
          const bound = attempt.hostCapabilities?.bindToolSurface([tool])[0];
          expect(bound).toBeDefined();
          const result = await bound!.execute("fork-requester", {});
          if (attempt.suppressNextUserMessagePersistence) {
            expect(result.details).toEqual({});
            expect(attempt.hostCapabilities?.annotateCurrentUserTurn).toBeUndefined();
          } else {
            expect(result.details).toMatchObject({
              userEntryId: recorder.getAdmissionReceipt()?.entryId,
            });
            const annotate = attempt.hostCapabilities?.annotateCurrentUserTurn;
            expect(annotate).toBeTypeOf("function");
            await annotate?.(annotation);
          }
          return createAttemptResult(target.sessionId);
        },
      });
      const config = providerRuntimeConfig("codex", "native");
      const params = {
        ...createAttemptParams(config),
        ...target,
        workspaceDir,
        cwd,
        sessionTarget: target,
        userTurnTranscriptRecorder: recorder,
      };
      setRuntimeConfigSnapshot(config);
      try {
        await recorder.withPendingInput?.(() => runAgentHarnessAttempt(params));
        const admission = recorder.getAdmissionReceipt();
        expect(admission).toBeDefined();
        const committed = await loadTranscriptEvents(target);
        expect(
          committed.filter((event) => asOptionalRecord(event)?.type === "message"),
        ).toHaveLength(1);
        expect(committed).toContainEqual(
          expect.objectContaining({
            id: admission?.entryId,
            message: expect.objectContaining({
              role: "user",
              content: "hello",
              idempotencyKey: "run-1:user",
              __openclaw: expect.objectContaining({ ...annotation, runId: "run-1" }),
            }),
          }),
        );
        expect(await listSessionPendingInputs(target)).toEqual({ items: [], total: 0 });
        await runAgentHarnessAttempt({ ...params, suppressNextUserMessagePersistence: true });
        expect(await loadTranscriptEvents(target)).toEqual(committed);
      } finally {
        recorder.finishPendingInput?.("interrupted", "failed");
      }
    },
  );

  it("attributes a native ACP attempt using its registered owner", async () => {
    registerAgentHarness(
      {
        id: "acp-opencode",
        label: "Native ACP fixture",
        supports: () => ({ supported: true, priority: 100 }),
        runAttempt: async () => createAttemptResult("acp-opencode"),
      },
      { ownerPluginId: "acpx" },
    );
    enableTurnObjectCensus();
    const registered = getRegisteredAgentHarness("acp-opencode");
    if (!registered) {
      throw new Error("Expected the registered ACP harness");
    }
    const attempts = () =>
      readTurnObjectCensus()
        .filter(
          (row) => row.kind === "attempt_context" && row.harness === "acp" && row.outcome === "ok",
        )
        .reduce((count, row) => count + row.created, 0);
    const before = attempts();
    const result = await runAgentHarnessAttempt(createAttemptParams(), {
      auth: "native",
      harness: registered.harness,
      assertCurrent: async () => {},
    });
    expect(result.terminal.kind).toBe("ok");
    expect(result.agentHarnessId).toBe("acp-opencode");
    expect(readTurnObjectCensus()).toContainEqual(
      expect.objectContaining({
        kind: "attempt_context",
        harness: "acp",
        outcome: "ok",
        created: before + 1,
      }),
    );
  });

  it("uses registry ownership rather than declared harness metadata for approvals", async () => {
    let observedApprovalOwner: string | undefined;
    mockCallGatewayTool.mockImplementationOnce(async () => {
      observedApprovalOwner = getGatewayToolCallerIdentity()?.approvalOwnerPluginId;
      return undefined;
    });
    registerAgentHarness(
      {
        id: "spoofed",
        label: "Spoofed",
        pluginId: "codex",
        supports: () => ({ supported: true, priority: 100 }),
        runAttempt: async (attempt) => {
          await attempt.hostCapabilities?.requestApproval({
            title: "Approval",
            description: "Registry owner proof",
            severity: "warning",
            toolName: "exec",
            timeoutMs: 1_000,
          });
          return createAttemptResult("spoofed");
        },
      },
      { ownerPluginId: "actual-owner" },
    );
    const params = createAttemptParams(providerRuntimeConfig("codex", "spoofed"));
    params.agentId = "main";
    params.sessionKey = "agent:main:session-1";

    await runAgentHarnessAttempt(params);

    expect(observedApprovalOwner).toBe("actual-owner");
  });

  it.each(["declared", "missing", "expanded"] as const)(
    "limits selected harness Full authority to its captured node commands (%s)",
    async (descriptor) => {
      const root = trajectoryTempDirs.make("openclaw-harness-node-authority-");
      const sessionTarget = {
        agentId: "main",
        sessionId: "session-1",
        sessionKey: "agent:main:session-1",
        storePath: path.join(root, "agents", "main", "sessions", "sessions.json"),
      };
      await replaceSessionEntry(sessionTarget, {
        sessionId: sessionTarget.sessionId,
        updatedAt: 10,
        permissionMode: "full",
      });
      const workspace = {
        workspaceDir: path.join(root, "workspace"),
        sessionId: sessionTarget.sessionId,
        sessionKey: sessionTarget.sessionKey,
        environmentId: "environment-1",
        ownerEpoch: 1,
      };
      const launchCommand = "fixture.exec.launch";
      const unrelatedCommand = "fixture.maintenance.apply";
      const requiredNodeCommands = [launchCommand];
      const command = descriptor === "expanded" ? unrelatedCommand : launchCommand;
      const effect = vi.fn(async (assertCurrent: () => void) => {
        assertCurrent();
        return "launched";
      });
      registerAgentHarness(
        {
          id: "node-harness",
          label: "Node harness",
          cloudPlacement: {
            mode: "remote-exec",
            ...(descriptor !== "missing"
              ? { devicePlacement: { requiredNodeCommands, consumesWorkerSlot: false } }
              : {}),
          },
          supports: () => ({ supported: true, priority: 100 }),
          runAttempt: async () => {
            const invoke = getPluginRuntimeGatewayRequestScope()?.invokeWithSessionNodeAuthority;
            if (!invoke) {
              throw new Error("Expected the selected harness's admitted node invocation scope");
            }
            if (descriptor === "expanded") {
              requiredNodeCommands.push(unrelatedCommand);
            }
            const result = await invoke(
              { source: "session-full", pluginId: "fixture", nodeId: "node-1", command, workspace },
              effect,
            );
            expect(result).toBe(descriptor === "declared" ? "launched" : undefined);
            return createAttemptResult("node-harness");
          },
        },
        { ownerPluginId: "fixture" },
      );
      const registry = getActivePluginRegistry();
      if (!registry) {
        throw new Error("Expected the registered harness's plugin registry");
      }
      const record = createPluginRecord({
        id: "fixture",
        source: "fixture",
        origin: "bundled",
        enabled: true,
        configSchema: true,
      });
      registry.plugins.push(record);
      const context = {} as GatewayRequestContext;
      bindGatewayContextResolver(selectionAdmittedRunContext, () => context);
      try {
        const params = createAttemptParams(providerRuntimeConfig("codex", "node-harness"));
        params.agentId = sessionTarget.agentId;
        params.sessionKey = sessionTarget.sessionKey;
        params.sessionTarget = sessionTarget;
        params.permissionMode = "full";
        await withPluginRuntimeGatewayRequestScope(
          {
            isWebchatConnect: () => false,
            assertNodeExecutionCurrent: (request) => {
              expect(request).toMatchObject({
                runId: params.runId,
                agentId: sessionTarget.agentId,
                nodeId: "node-1",
                workspace,
              });
            },
          },
          () => runAgentHarnessAttempt(params),
        );
        expect(effect).toHaveBeenCalledTimes(descriptor === "declared" ? 1 : 0);
      } finally {
        clearGatewayContextResolver(selectionAdmittedRunContext);
        registry.plugins.splice(registry.plugins.indexOf(record), 1);
      }
    },
  );

  it("routes settled turns through an explicit finalizer without private state", async () => {
    const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async () => createAttemptResult("run"));
    let hostAuthorityActive = true;
    const finalizeSettledTurn = vi.fn<NonNullable<AgentHarness["finalizeSettledTurn"]>>(
      async ({ attempt, settledAttempt: _settledAttempt }) => {
        hostAuthorityActive = isHostScopedAgentToolActive("openclaw");
        expect(attempt.operation).toBe("settled-tool-finalization");
        expect(attempt).not.toHaveProperty("hostCapabilities");
        expect(attempt).not.toHaveProperty("onSettledTurn");
        for (const { field } of privateHarnessParamCases) {
          expect(attempt).not.toHaveProperty(field);
        }
        return {
          assistant: makeAgentAssistantMessage({
            content: [{ type: "text", text: "final answer" }],
            model: "gpt-5.5",
            usage: createZeroUsageFixture(),
          }),
        };
      },
    );
    const harness: AgentHarness = registerHarness({
      id: "codex",
      label: "Codex",
      supports: () => ({ supported: true, priority: 100 }),
      runAttempt,
      finalizeSettledTurn,
    });

    const params = Object.assign(
      createAttemptParams(providerRuntimeConfig("codex", "codex")),
      Object.fromEntries(privateHarnessParamCases.map(({ field, value }) => [field, value])),
    );
    params.onSettledTurn = vi.fn();
    const settledAttempt = createAttemptResult("settled");

    await expect(
      runAgentHarnessSettledTurnFinalization(params, settledAttempt, harness),
    ).resolves.toMatchObject({
      outcome: "answered",
      result: {
        assistant: { content: [{ type: "text", text: "final answer" }] },
      },
    });
    expect(runAttempt).not.toHaveBeenCalled();
    expect(hostAuthorityActive).toBe(false);
    for (const { field, value } of privateHarnessParamCases) {
      expect(params).toHaveProperty(field, value);
    }
    expect(finalizeSettledTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        settledAttempt,
        attempt: expect.objectContaining({ provider: "codex" }),
      }),
    );
  });

  it("fails closed when the selected harness has no settled-turn finalizer", async () => {
    const harness: AgentHarness = registerHarness({
      id: "codex",
      label: "Codex",
      supports: () => ({ supported: true, priority: 100 }),
      runAttempt: async () => createAttemptResult("run"),
    });

    await expect(
      runAgentHarnessSettledTurnFinalization(
        createAttemptParams(providerRuntimeConfig("codex", "codex")),
        createAttemptResult("settled"),
        harness,
      ),
    ).rejects.toThrow("Agent harness codex cannot safely finalize a settled tool turn");
  });

  it("binds the host OpenClaw tool to the SDK construction path without leaking authority", async () => {
    const harnessId = "codex";
    let receivedPrivateAuthority = true;
    let hostScopeActive = false;
    let toolNames: string[] = [];
    const pluginRunAttempt = vi.fn<AgentHarness["runAttempt"]>(async (attemptParams) => {
      expect(attemptParams.replyOperation).toBeDefined();
      expect(attemptParams.replyOperation).toBe(
        getSessionControllerOperation("agent:main:private-projection"),
      );
      receivedPrivateAuthority = "systemAgentTool" in attemptParams;
      await Promise.resolve();
      hostScopeActive = isHostScopedAgentToolActive("openclaw");
      toolNames = createOpenClawCodingTools({
        config: { tools: { allow: ["read"], deny: ["openclaw"], toolSearch: true } },
        runtimeToolAllowlist: ["openclaw"],
        toolConstructionPlan: createOpenClawOnlyToolConstructionPlan(),
      }).map((tool) => tool.name);
      return createAttemptResult(harnessId);
    });
    registerHarness({
      id: harnessId,
      label: harnessId,
      supports: () => ({ supported: true, priority: 100 }),
      runAttempt: pluginRunAttempt,
    });
    const params = createAttemptParams(
      providerRuntimeConfig("codex", harnessId),
    ) as EmbeddedRunAttemptParams & { systemAgentTool?: SystemAgentToolOptions };
    Object.assign(
      params,
      Object.fromEntries(privateHarnessParamCases.map(({ field, value }) => [field, value])),
    );
    params.toolsAllow = ["openclaw"];
    params.systemAgentTool = { surface: "cli", proposalRef: {}, directiveRef: {} };
    params.sessionKey = "agent:main:private-projection";

    await runAgentHarnessAttempt(params);

    expect(pluginRunAttempt).toHaveBeenCalledTimes(1);
    for (const { field, value } of privateHarnessParamCases) {
      expect(params).toHaveProperty(field, value);
      expect(pluginRunAttempt.mock.calls[0]?.[0]).not.toHaveProperty(field);
    }
    expect(receivedPrivateAuthority).toBe(false);
    expect(hostScopeActive).toBe(true);
    expect(toolNames).toEqual(["openclaw"]);
    expect(isHostScopedAgentToolActive("openclaw")).toBe(false);
  });

  it.each(["active", "work ended", "restart"])(
    "persists accepted plugin trajectory events when %s without admitting late events",
    async (lifetime) => {
      const work = new AsyncWorkScope();
      selectionAdmission.close();
      selectionAdmission = prepareAgentRunAdmission({
        cfg: {},
        facts: {
          runId: "run-trajectory",
          agentId: "main",
          ingress: { kind: "system", boundary: "harness-trajectory-test", state: "present" },
        },
        operationalRunInstance: createOperationalRunInstanceRef("run-trajectory"),
        assertSourceCurrent: () => work.signal.throwIfAborted(),
      });
      selectionAdmittedRunContext = await selectionAdmission.admit("plugin-harness");
      const tempDir = trajectoryTempDirs.make("openclaw-harness-trajectory-");
      const storePath = path.join(tempDir, "agents", "main", "sessions", "sessions.json");
      const sessionKey = "agent:main:main";
      await replaceSessionEntry(
        { sessionKey, storePath },
        { sessionId: "session-1", updatedAt: 10 },
      );
      const trajectoryRecorder = await createTrajectoryRuntimeRecorder({
        sessionId: "session-1",
        sessionKey,
        sessionTarget: { agentId: "main", sessionId: "session-1", sessionKey, storePath },
      });
      if (!trajectoryRecorder) {
        throw new Error("Expected SQLite trajectory recorder");
      }
      registerHarness({
        runAttempt: async (attempt) => {
          const trajectory = attempt.hostCapabilities?.trajectory;
          if (!trajectory) {
            throw new Error("Expected host trajectory capability");
          }
          trajectory.recordEvent("plugin.selected");
          if (lifetime !== "active") {
            work.beginClose(lifetime === "restart" ? createAgentRunRestartAbortError() : undefined);
            expect(() => trajectory.recordEvent("plugin.late")).toThrow();
          }
          await trajectory.flush();
          return createAttemptResult("codex");
        },
      });
      const params = createAttemptParams(providerRuntimeConfig("codex", "codex"));
      params.sessionKey = sessionKey;
      params.trajectoryRecorder = trajectoryRecorder;

      try {
        await work.track(() => runAgentHarnessAttempt(params));
      } finally {
        await work.drain();
      }

      expect(
        await loadSqliteTrajectoryRuntimeEvents({ sessionId: "session-1", storePath }),
      ).toEqual([expect.objectContaining({ source: "runtime", type: "plugin.selected" })]);
    },
  );

  it.each([
    { boundary: "missing admission", selection: "host", ownership: "none" },
    { boundary: "missing terminal", selection: "host", ownership: "none" },
    { boundary: "complete", selection: "native different", ownership: "none" },
    { boundary: "complete", selection: "native different", ownership: "native" },
    { boundary: "complete", selection: "native different", ownership: "host" },
    { boundary: "complete", selection: "host", ownership: "native" },
  ] as const)(
    "records terminal context for $selection with $ownership ownership only with complete anchors: $boundary",
    async ({ boundary, selection, ownership }) => {
      const admission = {
        ...createTranscriptAnchor("user-1", 1, 0),
        logicalTurnId: "scheduled-turn",
        role: "user" as const,
      };
      const terminal = createTranscriptAnchor("assistant-1", 2, 1);
      const onContextEngineTurnCandidate = vi.fn();
      const params = createAttemptParams(providerRuntimeConfig("codex", "codex"));
      const runtimeModelSelection =
        selection === "host" ? undefined : { provider: "native-provider", model: "native-model" };
      registerHarness({
        runAttempt: async () => ({
          ...createAttemptResult("session-1"),
          ...(runtimeModelSelection ? { runtimeModelSelection } : {}),
          contextEngineTerminalAnchor: boundary === "missing terminal" ? undefined : terminal,
        }),
      });
      const registration = getRegisteredAgentHarness("codex");
      if (!registration) {
        throw new Error("expected registered Codex harness");
      }
      params.agentHarnessRuntimeOverride = "codex";
      params.sessionKey = admission.sessionKey;
      params.sessionTarget = {
        agentId: admission.agentId,
        sessionId: admission.sessionId,
        sessionKey: admission.sessionKey,
        storePath: admission.storePath,
      };
      params.bootstrapContextRunKind = "cron";
      params.model = { ...params.model, contextWindow: 180_000 };
      params.modelContextWindow = 200_000;
      params.contextTokenBudget = 180_000;
      params.userTurnTranscriptRecorder =
        boundary === "missing admission" ? undefined : createTranscriptRecorder(admission);
      params.onContextEngineTurnCandidate = onContextEngineTurnCandidate;

      const nativeSessionRuntime =
        ownership === "none"
          ? undefined
          : {
              harness: registration.harness,
              ...(ownership === "native"
                ? { auth: "native" as const }
                : {
                    auth: "host" as const,
                    modelRef: { provider: params.provider, model: params.modelId },
                  }),
              assertCurrent: async () => {},
            };
      await runAgentHarnessAttempt(params, nativeSessionRuntime);

      if (boundary === "complete") {
        expect(onContextEngineTurnCandidate).toHaveBeenCalledOnce();
        expect(onContextEngineTurnCandidate).toHaveBeenCalledWith(
          expect.objectContaining({
            boundary: { admission, terminal },
            promptError: false,
            aborted: false,
            yieldAborted: false,
            runtimeContext:
              runtimeModelSelection &&
              (nativeSessionRuntime ||
                runtimeModelSelection.provider !== params.provider ||
                runtimeModelSelection.model !== params.modelId)
                ? {
                    provider: runtimeModelSelection.provider,
                    modelId: runtimeModelSelection.model,
                  }
                : {
                    provider: params.provider,
                    modelId: params.modelId,
                    modelContextWindow: 200_000,
                    tokenBudget: 180_000,
                  },
          }),
        );
      } else {
        expect(onContextEngineTurnCandidate).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    { change: "none", tokenBudget: 400_000, expectedBudget: 379_985 },
    { change: "observed window", tokenBudget: 400_000, expectedBudget: 379_985 },
    { change: "smaller budget", tokenBudget: 120_000, expectedBudget: 120_000 },
    { change: "mutable settings", tokenBudget: 400_000, expectedBudget: 379_985 },
    { change: "model", tokenBudget: 400_000, expectedBudget: undefined },
    { change: "provider", tokenBudget: 400_000, expectedBudget: undefined },
    { change: "session", tokenBudget: 400_000, expectedBudget: undefined },
    { change: "assembly failure", tokenBudget: 400_000, expectedBudget: undefined },
  ] as const)(
    "hands accepted native context only its bounded assembly settings: $change",
    async ({ change, tokenBudget, expectedBudget }) => {
      const admission = {
        ...createTranscriptAnchor("user-1", 1, 0),
        logicalTurnId: "bounded-turn",
        role: "user" as const,
      };
      const params = createAttemptParams(providerRuntimeConfig("codex", "codex"));
      params.sessionKey = admission.sessionKey;
      params.contextTokenBudget = tokenBudget;
      params.userTurnTranscriptRecorder = createTranscriptRecorder(admission);
      const record = vi.fn();
      params.onContextEngineTurnCandidate = record;
      const engine = createContextEngineRequiringAssembly();
      if (change === "assembly failure") {
        engine.assemble = async () => {
          throw new Error("assembly unavailable");
        };
      } else if (change === "mutable settings") {
        engine.assemble = async ({ messages, runtimeSettings }) => {
          if (runtimeSettings) {
            runtimeSettings.limits.promptTokenBudget = 900_000;
            runtimeSettings.model.resolved = "mutated-model";
          }
          return { messages, estimatedTokens: 0 };
        };
      }
      registerHarness({
        runAttempt: async (attempt) => {
          await assembleHarnessContextEngine({
            contextEngine: engine,
            sessionId: attempt.sessionId,
            sessionKey: attempt.sessionKey,
            providerId: attempt.provider,
            modelId: attempt.modelId,
            messages: [],
            tokenBudget: attempt.contextTokenBudget,
            promptBudget: {
              contextTokens: 400_000,
              reserveTokens: 20_000,
              systemPrompt: "",
              prompt: "",
            },
          }).catch(() => undefined);
          return {
            ...createAttemptResult(change === "session" ? "other-session" : attempt.sessionId),
            ...(change === "observed window"
              ? { contextTokens: 475_000, contextTokensSource: "runtime" as const }
              : {}),
            contextEngineTerminalAnchor: createTranscriptAnchor("assistant-1", 2, 1),
            runtimeModelSelection: {
              provider: change === "provider" ? "other-provider" : attempt.provider,
              model: change === "model" ? "other-model" : attempt.modelId,
            },
          };
        },
      });

      const registration = getRegisteredAgentHarness("codex");
      if (!registration) {
        throw new Error("expected registered native harness");
      }
      await runAgentHarnessAttempt(params, {
        harness: registration.harness,
        auth: "native",
        assertCurrent: async () => {},
      });

      expect(record).toHaveBeenCalledOnce();
      const facts = record.mock.calls[0]![0];
      if (expectedBudget === undefined) {
        expect(facts.runtimeContext).not.toHaveProperty("tokenBudget");
      } else {
        expect(facts.runtimeContext.tokenBudget).toBe(expectedBudget);
      }
      if (change === "observed window") {
        expect(facts.runtimeContext.modelContextWindow).toBe(475_000);
      }
    },
  );

  it.each(["failed", "aborted"] as const)(
    "does not reuse assembly from a %s attempt in its retry",
    async (terminalKind) => {
      const params = createAttemptParams(providerRuntimeConfig("codex", "codex"));
      const admission = {
        ...createTranscriptAnchor("user-1", 1, 0),
        logicalTurnId: "retry-turn",
        role: "user" as const,
      };
      params.sessionKey = admission.sessionKey;
      params.userTurnTranscriptRecorder = createTranscriptRecorder(admission);
      const record = vi.fn();
      params.onContextEngineTurnCandidate = record;
      let attemptCount = 0;
      registerHarness({
        runAttempt: async (attempt) => {
          if (attemptCount++ === 0) {
            await assembleHarnessContextEngine({
              contextEngine: createContextEngineRequiringAssembly(),
              sessionId: attempt.sessionId,
              sessionKey: attempt.sessionKey,
              providerId: attempt.provider,
              modelId: attempt.modelId,
              tokenBudget: 400_000,
              messages: [],
            });
            return {
              ...createAttemptResult(attempt.sessionId),
              terminal:
                terminalKind === "failed"
                  ? { kind: "failed", source: "prompt", error: new Error("fixture failure") }
                  : { kind: "aborted", source: "external" },
              contextEngineTerminalAnchor: createTranscriptAnchor("assistant-1", 2, 1),
            };
          }
          return {
            ...createAttemptResult(attempt.sessionId),
            contextEngineTerminalAnchor: createTranscriptAnchor("assistant-1", 2, 1),
          };
        },
      });

      await runAgentHarnessAttempt(params);
      await runAgentHarnessAttempt(params);

      expect(record).toHaveBeenCalledTimes(2);
      expect(record.mock.calls[1]![0].runtimeContext?.tokenBudget).toBeUndefined();
    },
  );

  it("keeps concurrent attempt assemblies separate", async ({ signal }) => {
    const firstAssembled = Promise.withResolvers<void>();
    const secondAssembled = Promise.withResolvers<void>();
    const abort = new AbortController();
    const admissions: PreparedAgentRunAdmission[] = [];
    const completions: Promise<EmbeddedRunAttemptResult>[] = [];
    registerHarness({
      runAttempt: async (attempt) => {
        await assembleHarnessContextEngine({
          contextEngine: createContextEngineRequiringAssembly(),
          sessionId: attempt.sessionId,
          sessionKey: attempt.sessionKey,
          providerId: attempt.provider,
          modelId: attempt.modelId,
          tokenBudget: attempt.contextTokenBudget,
          messages: [],
        });
        if (attempt.contextTokenBudget === 400_000) {
          firstAssembled.resolve();
          await secondAssembled.promise;
        } else {
          secondAssembled.resolve();
        }
        return {
          ...createAttemptResult(attempt.sessionId),
          contextEngineTerminalAnchor: {
            ...createTranscriptAnchor("assistant-1", 2, 1),
            sessionId: attempt.sessionId,
            sessionKey: `agent:main:${attempt.sessionId}`,
          },
        };
      },
    });
    const run = async (tokenBudget: number) => {
      const sessionId = `concurrent-${tokenBudget}`;
      const prepared = prepareAgentRunAdmission({
        cfg: {},
        facts: {
          runId: sessionId,
          agentId: "main",
          ingress: { kind: "system", boundary: "harness-selection-test", state: "present" },
        },
        operationalRunInstance: createOperationalRunInstanceRef(sessionId),
      });
      admissions.push(prepared);
      const params = createHarnessAttemptParams(
        await prepared.admit("plugin-harness", sessionId),
        providerRuntimeConfig("codex", "codex"),
      );
      const admission = {
        ...createTranscriptAnchor("user-1", 1, 0),
        sessionId,
        sessionKey: `agent:main:${sessionId}`,
        logicalTurnId: sessionId,
        role: "user" as const,
      };
      params.sessionId = admission.sessionId;
      params.sessionKey = admission.sessionKey;
      params.sessionFile = `/tmp/${sessionId}.jsonl`;
      params.sessionTarget = {
        agentId: admission.agentId,
        sessionId: admission.sessionId,
        sessionKey: admission.sessionKey,
        storePath: admission.storePath,
      };
      params.abortSignal = abort.signal;
      params.contextTokenBudget = tokenBudget;
      params.userTurnTranscriptRecorder = createTranscriptRecorder(admission);
      const record = vi.fn();
      params.onContextEngineTurnCandidate = record;
      const completed = runAgentHarnessAttempt(params);
      completions.push(completed);
      return { record, completed };
    };
    try {
      const first = await run(400_000);
      await withinTest(
        awaitGateBeforeSettlement(
          firstAssembled.promise,
          first.completed,
          "first attempt ended before assembling context",
        ),
        signal,
      );
      const second = await run(120_000);
      await withinTest(Promise.all([first.completed, second.completed]), signal);

      expect(first.record.mock.calls[0]![0].runtimeContext?.tokenBudget).toBe(400_000);
      expect(second.record.mock.calls[0]![0].runtimeContext?.tokenBudget).toBe(120_000);
    } finally {
      secondAssembled.resolve();
      abort.abort();
      await Promise.allSettled(completions);
      for (const admission of admissions) {
        admission.close();
      }
    }
  });

  it.each([
    ["observed window", 475_000, "runtime", 500_000, undefined, 475_000, 475_000],
    ["configured observation", 475_000, "runtime-configured", 500_000, undefined, 475_000, 475_000],
    ["authored cap", undefined, undefined, 500_000, undefined, 500_000, 200_000],
    ["unknown window", undefined, undefined, undefined, undefined, undefined, 200_000],
    ["unrefreshed estimate", 380_000, "resolved", undefined, undefined, undefined, 200_000],
    ["resolved host budget", 475_000, "runtime", undefined, 180_000, 180_000, 200_000],
  ] as const)(
    "records context-engine completion capacity for %s",
    async (_case, reported, source, cap, resolvedBudget, budget, window) => {
      const admission = {
        ...createTranscriptAnchor("user-1", 1, 0),
        logicalTurnId: "native-owned-turn",
        role: "user" as const,
      };
      const onContextEngineTurnCandidate = vi.fn();
      const params = createAttemptParams(providerRuntimeConfig("codex", "codex"));
      registerHarness({
        runAttempt: async () => ({
          ...createAttemptResult("session-1"),
          contextTokens: reported,
          contextTokensSource: source,
          contextEngineTerminalAnchor: createTranscriptAnchor("assistant-1", 2, 1),
        }),
      });
      params.agentHarnessRuntimeOverride = "codex";
      params.sessionKey = admission.sessionKey;
      params.sessionTarget = {
        agentId: admission.agentId,
        sessionId: admission.sessionId,
        sessionKey: admission.sessionKey,
        storePath: admission.storePath,
      };
      params.modelContextWindow = 200_000;
      params.contextTokenBudget = resolvedBudget;
      params.authoredContextTokenCap = cap;
      params.userTurnTranscriptRecorder = createTranscriptRecorder(admission);
      params.onContextEngineTurnCandidate = onContextEngineTurnCandidate;

      await runAgentHarnessAttempt(params);

      expect(onContextEngineTurnCandidate).toHaveBeenCalledOnce();
      expect(onContextEngineTurnCandidate.mock.calls[0]?.[0]?.runtimeContext).toEqual({
        provider: params.provider,
        modelId: params.modelId,
        modelContextWindow: window,
        tokenBudget: budget,
      });
    },
  );

  it("drains pending context-engine turns before pinning a plugin harness", async () => {
    const order: string[] = [];
    const configuredEngine = createContextEngineRequiringAssembly();
    const fallbackEngine = {
      ...configuredEngine,
      info: { id: "legacy", name: "Legacy" },
    } satisfies ContextEngine;
    let effectiveEngine = configuredEngine;
    let degradedReason: string | undefined;
    const asEffective = (): ReturnType<ContextEngineLogicalTurnLease["begin"]> => ({
      engine: effectiveEngine,
      registeredId: effectiveEngine.info.id,
      mode: degradedReason ? "legacy-degraded" : "configured",
      ...(degradedReason ? { reason: degradedReason } : {}),
    });
    const lease = {
      ...createTurnLease(configuredEngine),
      get engine() {
        return effectiveEngine;
      },
      get effectiveEngine() {
        return effectiveEngine;
      },
      get effectiveEngineId() {
        return effectiveEngine.info.id;
      },
      effectiveEnginePluginId: undefined,
      get degraded() {
        return degradedReason !== undefined;
      },
      get degradedReason() {
        return degradedReason;
      },
      selectForHost: vi.fn(() => asEffective()),
      degradeBeforeStart: vi.fn((reason: string) => {
        degradedReason = reason;
        effectiveEngine = fallbackEngine;
        return asEffective();
      }),
      begin: vi.fn(() => {
        order.push("begin");
        return asEffective();
      }),
    } satisfies ContextEngineLogicalTurnLease;
    contextEngineTurnAttemptMocks.drainPendingContextEngineTurnsBeforeRun.mockImplementationOnce(
      async (params) => {
        const { lease: drainLease } = params as { lease: ContextEngineLogicalTurnLease };
        order.push("drain");
        drainLease.degradeBeforeStart("pending durable turn advancement is blocked");
      },
    );
    const receivedContextEngines: Array<ContextEngine | undefined> = [];
    registerHarness({
      runAttempt: async (attemptParams) => {
        order.push("run");
        receivedContextEngines.push(attemptParams.contextEngine);
        return createAttemptResult("session-1");
      },
    });
    const admission = {
      ...createTranscriptAnchor("user-1", 1, 0),
      logicalTurnId: "turn-1",
      role: "user" as const,
    };
    const params = createAttemptParams(providerRuntimeConfig("codex", "codex"));
    params.agentHarnessRuntimeOverride = "codex";
    params.contextEngineLogicalTurnLease = lease;
    params.userTurnTranscriptRecorder = createTranscriptRecorder(admission);

    await runAgentHarnessAttempt(params);

    expect(
      contextEngineTurnAttemptMocks.drainPendingContextEngineTurnsBeforeRun,
    ).toHaveBeenCalledWith({
      admission,
      lease,
      recorder: params.userTurnTranscriptRecorder,
      sessionTarget: undefined,
    });
    expect(order).toEqual(["drain", "begin", "run"]);
    expect(receivedContextEngines).toEqual([undefined]);
  });

  it("skips context engine activation and turn candidate recording when the harness owns session context natively", async () => {
    const begin = vi.fn();
    const lease = {
      engine: { info: { id: "lossless-claw", name: "Lossless Claw" } } as ContextEngine,
      effectiveEngine: { info: { id: "lossless-claw", name: "Lossless Claw" } } as ContextEngine,
      effectiveEngineId: "lossless-claw",
      degraded: false,
      disposed: false,
      selectForHost: vi.fn(),
      degradeBeforeStart: vi.fn(),
      begin,
      handOver: vi.fn(async () => {}),
      rebind: vi.fn(async () => {}),
      onDispose: vi.fn(),
      deferDisposalUntil: vi.fn(),
      dispose: vi.fn(async () => {}),
    } as unknown as ContextEngineLogicalTurnLease;
    const resolveSessionContextOwner = vi.fn(async () => "native" as const);
    const receivedContextEngines: Array<ContextEngine | undefined> = [];
    registerHarness({
      resolveSessionContextOwner,
      runAttempt: async (attemptParams) => {
        receivedContextEngines.push(attemptParams.contextEngine);
        return {
          ...createAttemptResult("session-1"),
          contextEngineTerminalAnchor: createTranscriptAnchor("assistant-1", 2, 1),
        };
      },
    });
    const admission = {
      ...createTranscriptAnchor("user-1", 1, 0),
      logicalTurnId: "turn-1",
      role: "user" as const,
    };
    const onContextEngineTurnCandidate = vi.fn();
    const params = createAttemptParams(providerRuntimeConfig("codex", "codex"));
    params.agentHarnessRuntimeOverride = "codex";
    params.contextEngineLogicalTurnLease = lease;
    params.userTurnTranscriptRecorder = createTranscriptRecorder(admission);
    params.onContextEngineTurnCandidate = onContextEngineTurnCandidate;

    await runAgentHarnessAttempt(params);

    expect(resolveSessionContextOwner).toHaveBeenCalledOnce();
    expect(begin).not.toHaveBeenCalled();
    expect(receivedContextEngines).toEqual([undefined]);
    expect(onContextEngineTurnCandidate).not.toHaveBeenCalled();
  });

  it("passes the effective tool surface to resolveSessionContextOwner so restricted turns keep context-engine lifecycle", async () => {
    const contextEngine = {
      info: { id: "lossless-claw", name: "Lossless Claw" },
    } as ContextEngine;
    const begin = vi.fn(async () => ({
      engine: contextEngine,
      degraded: false,
      rebound: false,
    }));
    const lease = {
      engine: contextEngine,
      effectiveEngine: contextEngine,
      effectiveEngineId: "lossless-claw",
      degraded: false,
      disposed: false,
      selectForHost: vi.fn(),
      degradeBeforeStart: vi.fn(),
      begin,
      handOver: vi.fn(async () => {}),
      rebind: vi.fn(async () => {}),
      onDispose: vi.fn(),
      deferDisposalUntil: vi.fn(),
      dispose: vi.fn(async () => {}),
    } as unknown as ContextEngineLogicalTurnLease;
    const resolveSessionContextOwner = vi.fn(async (input) =>
      input.nativeToolSurface === "host-isolated" ||
      Boolean(input.pluginHarnessToolPolicySafeDeniedTools?.length)
        ? ("context-engine" as const)
        : ("native" as const),
    );
    const receivedContextEngines: Array<ContextEngine | undefined> = [];
    registerHarness({
      conversationToolPolicySupport: "exact",
      conversationToolPolicySafeDenyTools: ["exec"],
      conversationToolPolicyNativeTools: ["read", "exec"],
      resolveSessionContextOwner,
      runAttempt: async (attemptParams) => {
        receivedContextEngines.push(attemptParams.contextEngine);
        return {
          ...createAttemptResult("session-1"),
          contextEngineTerminalAnchor: createTranscriptAnchor("assistant-1", 2, 1),
        };
      },
    });
    const admission = {
      ...createTranscriptAnchor("user-1", 1, 0),
      logicalTurnId: "turn-1",
      role: "user" as const,
    };
    const onContextEngineTurnCandidate = vi.fn();
    const params = createAttemptParams({
      ...providerRuntimeConfig("codex", "codex"),
      tools: { deny: ["exec"] },
    });
    params.agentHarnessRuntimeOverride = "codex";
    params.contextEngineLogicalTurnLease = lease;
    params.userTurnTranscriptRecorder = createTranscriptRecorder(admission);
    params.onContextEngineTurnCandidate = onContextEngineTurnCandidate;

    await runAgentHarnessAttempt(params);

    expect(resolveSessionContextOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginHarnessToolPolicySafeDeniedTools: ["exec"],
      }),
    );
    expect(begin).toHaveBeenCalledOnce();
    expect(receivedContextEngines).toEqual([contextEngine]);
    expect(onContextEngineTurnCandidate).toHaveBeenCalledOnce();
  });

  it("rejects broad allowlists for private OpenClaw authority", async () => {
    const toolsAllow = ["openclaw", "read"];
    const pluginRunAttempt = vi.fn<AgentHarness["runAttempt"]>(async () =>
      createAttemptResult("codex"),
    );
    registerHarness({
      runAttempt: pluginRunAttempt,
    });
    const params = createAttemptParams(
      providerRuntimeConfig("codex", "codex"),
    ) as EmbeddedRunAttemptParams & { systemAgentTool?: SystemAgentToolOptions };
    params.toolsAllow = toolsAllow;
    params.systemAgentTool = { surface: "cli", proposalRef: {}, directiveRef: {} };

    await expect(runAgentHarnessAttempt(params)).rejects.toThrow(
      'OpenClaw host authority requires toolsAllow: ["openclaw"]',
    );
    expect(pluginRunAttempt).not.toHaveBeenCalled();
    expect(isHostScopedAgentToolActive("openclaw")).toBe(false);
  });

  it("keeps the host OpenClaw allowlist across global, agent, and sandbox deny-all policy", async () => {
    const received: Array<{
      toolsAllow: string[] | undefined;
      extraSystemPrompt: string | undefined;
      hostScopeActive: boolean;
      policyScope: EmbeddedRunAttemptParams["pluginHarnessToolPolicyScope"];
    }> = [];
    const pluginRunAttempt = vi.fn<AgentHarness["runAttempt"]>(async (attemptParams) => {
      received.push({
        toolsAllow: attemptParams.toolsAllow,
        extraSystemPrompt: attemptParams.extraSystemPrompt,
        hostScopeActive: isHostScopedAgentToolActive("openclaw"),
        policyScope: attemptParams.pluginHarnessToolPolicyScope,
      });
      return createAttemptResult("codex");
    });
    registerHarness({
      runAttempt: pluginRunAttempt,
    });
    const cases: Array<{
      config: OpenClawConfig;
      agentId?: string;
      sessionKey?: string;
    }> = [
      { config: { tools: { deny: ["*"] } } as OpenClawConfig },
      {
        config: {
          agents: { entries: { worker: { tools: { deny: ["*"] } } } },
        } as OpenClawConfig,
        agentId: "worker",
      },
      {
        config: {
          agents: { defaults: { sandbox: { mode: "all" } } },
          tools: { sandbox: { tools: { deny: ["*"] } } },
        } as OpenClawConfig,
        sessionKey: "agent:main:session-1",
      },
    ];

    for (const [index, testCase] of cases.entries()) {
      const params = createAttemptParams(testCase.config) as EmbeddedRunAttemptParams & {
        systemAgentTool?: SystemAgentToolOptions;
      };
      params.sessionId = `session-${index}`;
      params.agentHarnessRuntimeOverride = "codex";
      params.agentId = testCase.agentId ?? "main";
      params.sessionKey = testCase.sessionKey;
      params.toolsAllow = ["openclaw"];
      params.systemAgentTool = { surface: "cli", proposalRef: {}, directiveRef: {} };
      await runAgentHarnessAttempt(params);
    }

    expect(received).toEqual([
      {
        toolsAllow: ["openclaw"],
        extraSystemPrompt: undefined,
        hostScopeActive: true,
        policyScope: "conversation",
      },
      {
        toolsAllow: ["openclaw"],
        extraSystemPrompt: undefined,
        hostScopeActive: true,
        policyScope: "conversation",
      },
      {
        toolsAllow: ["openclaw"],
        extraSystemPrompt: undefined,
        hostScopeActive: true,
        policyScope: "conversation",
      },
    ]);
    expect(isHostScopedAgentToolActive("openclaw")).toBe(false);
  });

  it("unwraps sentinels only at the plugin harness handoff", async () => {
    const pluginRunAttempt = vi.fn<AgentHarness["runAttempt"]>(async () =>
      createAttemptResult("codex"),
    );
    registerHarness({
      runAttempt: pluginRunAttempt,
    });
    const secret = "plugin-provider-secret";
    const sentinel = mintSecretSentinel(secret, { label: "model-auth:codex" });
    const params = createAttemptParams(providerRuntimeConfig("codex", "codex"));
    params.resolvedApiKey = sentinel;
    params.model = {
      ...params.model,
      headers: { Authorization: `Bearer ${sentinel}`, "X-Optional": null } as never,
    };

    await runAgentHarnessAttempt(params);

    const handedOff = pluginRunAttempt.mock.calls[0]?.[0];
    expect(handedOff?.resolvedApiKey).toBe(secret);
    expect(handedOff?.model.headers?.Authorization).toBe(`Bearer ${secret}`);
    expect(handedOff?.model.headers?.["X-Optional"]).toBeNull();
    expect(params.resolvedApiKey).toBe(sentinel);
  });

  it("annotates non-ok harness result classifications for outer model fallback", async () => {
    const classify = vi.fn<NonNullable<AgentHarness["classify"]>>(() => "empty" as const);
    const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async () => createAttemptResult("codex"));
    registerHarness({
      id: "codex",
      label: "Classifying Codex",
      supports: (ctx) =>
        ctx.provider === "codex" ? { supported: true, priority: 100 } : { supported: false },
      runAttempt,
      classify,
    });

    const params = createAttemptParams();
    const result = await runAgentHarnessAttempt(params);

    const classifyCall = classify.mock.calls.at(0);
    expect(classifyCall?.[0].sessionIdUsed).toBe("codex");
    expect(classifyCall?.[1]).toEqual(
      expect.objectContaining({
        hostCapabilities: expect.objectContaining({ kind: "agent-harness-host-capability" }),
        pluginHarnessToolPolicyRestricted: false,
        runId: params.runId,
        sessionId: params.sessionId,
      }),
    );
    expect(classifyCall?.[1]).not.toHaveProperty("admittedRunContext");
    expect(classifyCall?.[1]).not.toHaveProperty("operationalRunInstance");
    expect(result.agentHarnessId).toBe("codex");
    expect(result.agentHarnessResultClassification).toBe("empty");
  });

  it("surfaces an auto-selected plugin harness failure instead of replaying through OpenClaw", async () => {
    registerFailingCodexHarness();

    await expect(runAgentHarnessAttempt(createAttemptParams())).rejects.toThrow(
      "codex startup failed",
    );
    expect(agentRunAttempt).not.toHaveBeenCalled();
  });

  it("projects deferred route support into the final attempt selection", async () => {
    const supports = vi.fn((ctx: Parameters<AgentHarness["supports"]>[0]) =>
      ctx.modelProvider?.preparedAuth?.source === "harness" &&
      ctx.modelProvider.requestTransportOverrides === "none" &&
      ctx.modelProvider.runtimePolicy?.compatibleIds.includes("codex")
        ? { supported: true as const, priority: 100 }
        : { supported: false as const, reason: "prepared route support is missing" },
    );
    registerHarness({
      supports,
      runAttempt: vi.fn(async () => createAttemptResult("codex")),
    });
    const params = createAttemptParams();
    params.provider = "openai";
    params.modelId = "gpt-5.5";
    params.model = {
      id: "gpt-5.5",
      provider: "openai",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
    } as Model;
    params.agentHarnessRuntimeOverride = "codex";
    params.runtimePlan = {
      auth: {
        providerForAuth: "openai",
        authProfileProviderForAuth: "openai",
        harnessAuthProvider: "openai",
        deferredRouteSupport: {
          requestTransportOverrides: "none",
          runtimePolicy: { compatibleIds: ["openclaw", "codex"] },
        },
      },
    } as never;

    await expect(runAgentHarnessAttempt(params)).resolves.toMatchObject({
      sessionIdUsed: "codex",
    });
    expect(supports).toHaveBeenCalledWith(
      expect.objectContaining({
        modelProvider: expect.objectContaining({
          requestTransportOverrides: "none",
          runtimePolicy: { compatibleIds: ["openclaw", "codex"] },
          preparedAuth: { source: "harness" },
        }),
      }),
    );
  });

  it("keeps a session-pinned Codex harness across outer provider overrides", async () => {
    registerSuccessfulCodexHarness();

    const result = await runAgentHarnessAttempt({
      ...createAttemptParams(),
      provider: "anthropic",
      modelId: "claude-opus-4-6",
      agentHarnessId: "codex",
    });

    expect(result.sessionIdUsed).toBe("codex");
    expect(agentRunAttempt).not.toHaveBeenCalled();
  });

  it("falls back to OpenClaw when the implicit OpenAI Codex harness is unavailable", async () => {
    expect(resolveAgentHarnessPolicy({ provider: "openai", modelId: "gpt-5.4" })).toEqual({
      runtime: "codex",
      runtimeSource: "implicit",
    });
    expect(resolveAvailableAgentHarnessPolicy({ provider: "openai", modelId: "gpt-5.4" })).toEqual({
      runtime: "openclaw",
      runtimeSource: "implicit",
    });

    await ensureSelectedAgentHarnessPlugin({
      provider: "openai",
      modelId: "gpt-5.4",
      workspaceDir: "/tmp/workspace",
      pluginRegistry: getActivePluginRegistry() ?? undefined,
    });

    const result = await runAgentHarnessAttempt({
      ...createAttemptParams(),
      provider: "openai",
      modelId: "gpt-5.4",
    });

    expect(result.sessionIdUsed).toBe("openclaw");
    expect(agentRunAttempt).toHaveBeenCalledTimes(1);
  });

  it("collapses channel group sender deny-all to empty toolsAllow for plugin harnesses", async () => {
    const delivered = vi.fn(async () => {});
    const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async (prepared) => {
      const handle = createEmbeddedRunHandle({
        runId: prepared.runId,
        toolAuthorityFingerprint: prepared.toolAuthorityFingerprint,
        queueMessage: delivered,
        guarded: true,
        supportsTranscriptCommitWait: true,
      });
      setActiveEmbeddedRun(prepared.sessionId, handle, prepared.sessionKey, prepared.sessionFile);
      try {
        await expect(
          steerTestSessionTurn(prepared.sessionId, "Continue", {
            isInboundUserMessage: true,
            toolAuthorityOverlay: {
              senderIsOwner: false,
              disableTools: false,
              traceAuthorized: false,
              messageProvider: "telegram",
              groupId: "test-deny-room",
              senderId: "test-denied-sender",
            },
          }),
        ).resolves.toMatchObject({ status: "accepted" });
        expect(delivered).toHaveBeenCalledOnce();
      } finally {
        clearActiveEmbeddedRun(prepared.sessionId, handle, prepared.sessionKey);
      }
      return createAttemptResult("codex");
    });
    registerHarness({
      conversationToolPolicySupport: "exact",
      supports: (ctx) =>
        ctx.provider === "codex" ? { supported: true, priority: 100 } : { supported: false },
      runAttempt,
    });

    await runAgentHarnessAttempt({
      ...createAttemptParams(groupSenderDenyAllConfig()),
      agentId: "main",
      sessionKey: "agent:main:telegram:group:test-deny-room",
      messageProvider: "telegram",
      groupId: "test-deny-room",
      senderId: "test-denied-sender",
      extraSystemPrompt: "Existing operator note.",
    });

    expect(runAttempt).toHaveBeenCalledTimes(1);
    const attempt = runAttempt.mock.calls[0]?.[0];
    expect(attempt?.toolsAllow).toEqual([]);
    expect(attempt?.extraSystemPrompt).toContain("Existing operator note.");
    expect(attempt?.extraSystemPrompt).toContain("this sender is not allowed by policy");
  });

  it("passes partial conversation policy to harnesses that enforce it exactly", async () => {
    const received: Array<{
      conversationToolPolicy: EmbeddedRunAttemptParams["conversationToolPolicy"];
      pluginHarnessToolPolicyRestricted: boolean | undefined;
      pluginHarnessToolPolicyScope: EmbeddedRunAttemptParams["pluginHarnessToolPolicyScope"];
      toolsAllow: string[] | undefined;
    }> = [];
    const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async (attempt) => {
      received.push({
        conversationToolPolicy: attempt.conversationToolPolicy,
        pluginHarnessToolPolicyRestricted: attempt.pluginHarnessToolPolicyRestricted,
        pluginHarnessToolPolicyScope: attempt.pluginHarnessToolPolicyScope,
        toolsAllow: attempt.toolsAllow,
      });
      return createAttemptResult("codex");
    });
    registerHarness({
      conversationToolPolicySupport: "exact",
      supports: (ctx) =>
        ctx.provider === "codex" ? { supported: true, priority: 100 } : { supported: false },
      runAttempt,
    });

    for (const toolsAllow of [undefined, ["Read", "Bash"]]) {
      await runAgentHarnessAttempt({
        ...createAttemptParams(),
        conversationToolPolicy: { deny: ["exec"] },
        toolsAllow,
      });
    }

    expect(received).toEqual([
      {
        conversationToolPolicy: { deny: ["exec"] },
        pluginHarnessToolPolicyRestricted: true,
        pluginHarnessToolPolicyScope: "conversation",
        toolsAllow: undefined,
      },
      {
        conversationToolPolicy: { deny: ["exec"] },
        pluginHarnessToolPolicyRestricted: true,
        pluginHarnessToolPolicyScope: "turn",
        toolsAllow: ["Read", "Bash"],
      },
    ]);
  });

  it("isolates native tools unless every exact deny is explicitly safe", async () => {
    const received: Array<{
      restricted: boolean;
      safeDeniedTools?: readonly string[];
    }> = [];
    const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async (attempt) => {
      received.push({
        restricted: attempt.pluginHarnessToolPolicyRestricted === true,
        safeDeniedTools: attempt.pluginHarnessToolPolicySafeDeniedTools,
      });
      return createAttemptResult("codex");
    });
    registerHarness({
      id: "codex",
      label: "Codex",
      conversationToolPolicySupport: "exact",
      conversationToolPolicySafeDenyTools: [
        "tts",
        "music_generate",
        "image_generate",
        "browser",
        "unknown_native_tool",
      ],
      supports: (ctx) =>
        ctx.provider === "codex" ? { supported: true, priority: 100 } : { supported: false },
      runAttempt,
    } satisfies AgentHarness);

    const policies = [
      { deny: ["image_generate"] },
      { deny: ["tts", "music_generate"] },
      { deny: ["browser"] },
      { deny: ["exec"] },
      { deny: ["video_generate"] },
      { deny: ["unknown_native_tool"] },
      { deny: ["group:runtime"] },
      { deny: ["*"] },
      { allow: ["tts"] },
    ];
    for (const conversationToolPolicy of policies) {
      await runAgentHarnessAttempt({
        ...createAttemptParams(),
        conversationToolPolicy,
      });
    }

    expect(received.map((attempt) => attempt.restricted)).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(received[0]?.safeDeniedTools).toEqual(["image_generate"]);
  });

  it("isolates native capabilities restricted by effective profiles or explicit policy", async () => {
    const received: boolean[] = [];
    const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async (attempt) => {
      received.push(attempt.pluginHarnessToolPolicyRestricted === true);
      return createAttemptResult("codex");
    });
    const harness: AgentHarness = registerHarness({
      id: "codex",
      label: "Codex",
      conversationToolPolicySupport: "exact",
      conversationToolPolicyNativeTools: [
        "exec",
        "process",
        "read",
        "write",
        "edit",
        "apply_patch",
      ],
      supports: (ctx) =>
        ctx.provider === "codex" ? { supported: true, priority: 100 } : { supported: false },
      runAttempt,
    });

    const cases: Array<{
      config?: OpenClawConfig;
      conversationToolPolicy?: EmbeddedRunAttemptParams["conversationToolPolicy"];
      agentId?: string;
      sessionKey?: string;
      swarmCollector?: boolean;
    }> = [
      {},
      { config: { tools: { profile: "coding" } } as OpenClawConfig },
      { config: { tools: { profile: "full" } } },
      { config: { tools: { profile: "messaging" } } },
      { config: { tools: { profile: "minimal" } } },
      {
        config: {
          tools: { profile: "coding" },
          agents: { entries: { worker: { tools: { profile: "messaging" } } } },
        },
        agentId: "worker",
        sessionKey: "agent:worker:session-1",
      },
      {
        config: {
          tools: { profile: "messaging" },
          agents: { entries: { worker: { tools: { profile: "coding" } } } },
        },
        agentId: "worker",
        sessionKey: "agent:worker:session-1",
      },
      { config: { tools: { profile: "coding", byProvider: { codex: { profile: "messaging" } } } } },
      {
        config: {
          tools: { profile: "full" },
          agents: {
            entries: { worker: { tools: { byProvider: { codex: { profile: "minimal" } } } } },
          },
        },
        agentId: "worker",
        sessionKey: "agent:worker:session-1",
      },
      { config: { tools: { profile: "messaging", alsoAllow: ["group:fs", "group:runtime"] } } },
      { config: { tools: { profile: "minimal", alsoAllow: ["exec"] } } },
      { conversationToolPolicy: {} },
      { conversationToolPolicy: { allow: ["*"] } },
      { swarmCollector: false },
      { swarmCollector: true },
      { conversationToolPolicy: { deny: ["exec"] } },
      { config: { tools: { deny: ["exec"] } } as OpenClawConfig },
      {
        config: {
          agents: { entries: { worker: { tools: { deny: ["exec"] } } } },
        } as OpenClawConfig,
        agentId: "worker",
        sessionKey: "agent:worker:session-1",
      },
      {
        config: { tools: { deny: ["exec"] } } as OpenClawConfig,
        conversationToolPolicy: {},
      },
    ];
    const nativeRestrictions: boolean[] = [];

    for (const testCase of cases) {
      const params = {
        ...createAttemptParams(testCase.config),
        conversationToolPolicy: testCase.conversationToolPolicy,
        agentId: testCase.agentId ?? "main",
        sessionKey: testCase.sessionKey,
        swarmCollector: testCase.swarmCollector,
      };
      nativeRestrictions.push(
        (await prepareAgentHarnessNativeToolPolicies(params, harness)).toolPolicyRestricted,
      );
      await runAgentHarnessAttempt(params);
    }

    expect(received).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
      false,
      true,
      true,
      false,
      true,
      false,
      false,
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(nativeRestrictions).toEqual(received);
  });

  it.each([
    {
      name: "chat",
      sessionKey: undefined,
      text: "Other runtime cannot block `exec`, which this chat's tool policy denies. Use the embedded runtime or allow `exec`.",
    },
    {
      name: "subagent",
      sessionKey: "agent:main:subagent:child",
      text: "Other runtime can't run as a subagent with a restricted tool policy: it cannot block `exec`. Use the embedded runtime or allow `exec`.",
    },
  ])(
    "names the blocked tool before an unsupported plugin harness runs a $name turn",
    async ({ sessionKey, text }) => {
      const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async () =>
        createAttemptResult("other"),
      );
      registerHarness({
        id: "other",
        label: "Other runtime",
        supports: (ctx) =>
          ctx.provider === "codex" ? { supported: true, priority: 100 } : { supported: false },
        runAttempt,
      });

      await expect(
        runAgentHarnessAttempt({
          ...createAttemptParams(),
          ...(sessionKey ? { sessionKey } : {}),
          conversationToolPolicy: { deny: ["exec"] },
        }),
      ).rejects.toMatchObject({ message: text, userMessage: text });
      expect(runAttempt).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      name: "empty runtime allowlist",
      policy: { toolsAllow: [] },
      restricted: true,
      scope: "turn",
      tools: [],
      denyAll: true,
    },

    {
      name: "disabled tools with wildcard",
      policy: { disableTools: true, toolsAllow: ["*"] },
      restricted: true,
      scope: "turn",
      tools: [],
      denyAll: true,
    },

    {
      name: "overlapping runtime globs",
      policy: { toolsAllow: attachToolAllowlistIntersection([], [["web_*"], ["*_search"]]) },
      restricted: true,
      scope: "turn",
      tools: [],
      denyAll: false,
    },
    {
      name: "additive plugin grant",
      policy: {
        runtimePluginToolGrant: { pluginId: "grant-plugin", toolNames: ["proof_optional"] },
      },
      restricted: false,
      scope: "turn",
      tools: undefined,
      denyAll: false,
    },
    {
      name: "wildcard runtime allowlist",
      policy: { toolsAllow: ["*"] },
      restricted: false,
      scope: "conversation",
      tools: ["*"],
      denyAll: false,
    },
  ])(
    "preserves $name semantics at plugin handoff",
    async ({ policy, restricted, scope, tools, denyAll }) => {
      const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async () =>
        createAttemptResult("codex"),
      );
      registerHarness({
        conversationToolPolicySupport: "exact",
        conversationToolPolicySafeDenyTools: ["image_generate"],
        supports: (ctx) =>
          ctx.provider === "codex" ? { supported: true, priority: 100 } : { supported: false },
        runAttempt,
      });

      await runAgentHarnessAttempt({
        ...createAttemptParams(),
        ...policy,
        extraSystemPrompt: "Existing operator note.",
      });

      expect(runAttempt).toHaveBeenCalledTimes(1);
      const attempt = runAttempt.mock.calls[0]?.[0];
      expect(attempt?.pluginHarnessToolPolicyRestricted).toBe(restricted);
      expect(attempt?.pluginHarnessToolPolicyScope).toBe(scope);
      expect(attempt).not.toHaveProperty("runtimePluginToolGrant");
      expect(attempt?.toolsAllow).toEqual(tools);
      expect(attempt?.extraSystemPrompt).toContain("Existing operator note.");
      if (denyAll) {
        expect(attempt?.extraSystemPrompt).toContain(
          "Tool and file actions are disabled by runtime policy.",
        );
      } else {
        expect(attempt?.extraSystemPrompt).not.toContain(
          "Tool and file actions are disabled by runtime policy.",
        );
      }
    },
  );

  it.each([
    { name: "ordinary", policy: {}, eligible: true },
    { name: "wildcard runtime allowlist", policy: { toolsAllow: ["*"] }, eligible: true },
    {
      name: "finite runtime allowlist",
      policy: { toolsAllow: ["file_fetch"] },
      eligible: undefined,
    },
    {
      name: "group-restricted",
      policy: { conversationToolPolicy: { deny: ["exec"] } },
      eligible: undefined,
    },
  ] satisfies Array<{
    name: string;
    policy: Partial<EmbeddedRunAttemptParams>;
    eligible: true | undefined;
  }>)("gives $name host-created tools the prepared steering fact", async ({ policy, eligible }) => {
    const sessionKey = "agent:main:session-1";
    let identity: ReturnType<typeof getGatewayToolCallerIdentity>;
    using resolvePluginTools = vi
      .spyOn(pluginTools, "resolveOpenClawPluginToolsForOptionsAsync")
      .mockResolvedValue([
        {
          ...createStubTool("file_fetch"),
          execute: async () => {
            identity = getGatewayToolCallerIdentity();
            return { content: [], details: {} };
          },
        },
      ]);
    registerHarness({
      conversationToolPolicySupport: "exact",
      supports: (ctx) =>
        ctx.provider === "codex" ? { supported: true, priority: 100 } : { supported: false },
      runAttempt: async (attempt) => {
        const forwarded = { sessionEventSteerEligible: true } as Record<string, unknown>;
        const tools =
          (await attempt.hostCapabilities?.createToolSurfaceAsync?.({
            ...forwarded,
            sessionKey,
            runSessionKey: sessionKey,
            runtimeToolAllowlist: ["file_fetch"],
            includeCoreTools: false,
            toolConstructionPlan: createPluginOnlyToolConstructionPlan(),
          })) ?? [];
        await tools.find((tool) => tool.name === "file_fetch")?.execute("tool-call", {});
        return createAttemptResult("codex");
      },
    });

    await runAgentHarnessAttempt({ ...createAttemptParams(), sessionKey, ...policy });

    expect(resolvePluginTools).toHaveBeenCalled();
    expect(identity).toBeDefined();
    expect(identity?.sessionEventSteerEligible).toBe(eligible);
  });

  it("adds chat policy wording for plugin harness group deny-all", async () => {
    const runAttempt = vi.fn<AgentHarness["runAttempt"]>(async () => createAttemptResult("codex"));
    registerHarness({
      conversationToolPolicySupport: "exact",
      supports: (ctx) =>
        ctx.provider === "codex" ? { supported: true, priority: 100 } : { supported: false },
      runAttempt,
    });

    await runAgentHarnessAttempt({
      ...createAttemptParams(groupDenyAllConfig()),
      sessionKey: "agent:main:telegram:group:test-deny-room",
      messageProvider: "telegram",
      groupId: "test-deny-room",
      senderId: "test-denied-sender",
    });

    expect(runAttempt).toHaveBeenCalledTimes(1);
    const attempt = runAttempt.mock.calls[0]?.[0];
    expect(attempt?.toolsAllow).toEqual([]);
    expect(attempt?.extraSystemPrompt).toContain("this chat is not allowed by policy");
  });
});

describe("selectAgentHarness", () => {
  it("rejects a harness replaced during its support probe", () => {
    const replacement: AgentHarness = {
      id: "codex",
      label: "Replacement",
      supports: () => ({ supported: true }),
      runAttempt: async () => createAttemptResult("replacement"),
    };
    registerAgentHarness({
      ...replacement,
      supports: () => {
        registerAgentHarness(replacement);
        return { supported: true };
      },
    });

    expect(() =>
      selectAgentHarness({
        provider: "openai",
        modelId: "gpt-5.6-sol",
        agentHarnessRuntimeOverride: "codex",
      }),
    ).toThrow("changed during owner resolution");
  });

  it.each([
    ["Platform", "openai-responses", "https://api.openai.com/v1", ["agentsapi"]],
    ["ChatGPT", "openai-chatgpt-responses", "https://chatgpt.com/backend-api/codex", []],
  ] as const)(
    "keeps authored reasoning metadata and native controls on %s Codex",
    (_label, api, baseUrl, additionalRuntimes) => {
      const config: OpenClawConfig = {
        models: {
          providers: {
            openai: {
              baseUrl: "https://api.openai.com/v1",
              models: [
                {
                  id: "gpt-5.6-sol",
                  name: "Sol",
                  reasoning: true,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  maxTokens: 8192,
                  api,
                  baseUrl,
                  compat: {
                    supportsReasoningEffort: true,
                    supportedReasoningEfforts: "none,low,medium,high,xhigh,max,ultra".split(","),
                  },
                },
              ],
            },
          },
        },
        agents: {
          defaults: {
            models: {
              "openai/gpt-5.6-sol": {
                params: { thinking: "xhigh", fastMode: true, fastAutoOnSeconds: 30 },
              },
            },
          },
        },
      };
      registerAgentHarness({
        id: "codex",
        label: "Codex",
        supports: (ctx) =>
          ctx.modelProvider?.requestTransportOverrides === "present"
            ? { supported: false, fallbackRuntime: "openclaw" }
            : { supported: true },
        runAttempt: async () => createAttemptResult("codex"),
      });
      for (const runtime of [undefined, "codex", "openclaw"]) {
        expect(
          selectAgentHarness({
            provider: "openai",
            modelId: "gpt-5.6-sol",
            config,
            agentHarnessRuntimeOverride: runtime,
          }).id,
        ).toBe(runtime ?? "codex");
      }
      expect(
        buildAgentHarnessSupportContext({
          provider: "openai",
          modelId: "gpt-5.6-sol",
          requestedRuntime: "codex",
          config,
        }).modelProvider,
      ).toMatchObject({
        requestTransportOverrides: "none",
        runtimePolicy: { compatibleIds: ["openclaw", "codex", ...additionalRuntimes] },
      });
    },
  );

  it("falls back only for implicitly selected Codex transport rejection", () => {
    const supports = vi.fn((ctx: Parameters<AgentHarness["supports"]>[0]) =>
      ctx.modelProvider?.requestTransportOverrides === "present"
        ? {
            supported: false as const,
            reason: "custom provider request transport",
          }
        : { supported: true as const },
    );
    registerAgentHarness({
      id: "codex",
      label: "Codex",
      supports,
      runAttempt: vi.fn(async () => createAttemptResult("codex")),
    });
    const config = {
      models: {
        providers: {
          openai: {
            api: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            headers: { "x-route": "custom" },
            models: [],
          },
        },
      },
    } as OpenClawConfig;

    expect(
      resolveAvailableAgentHarnessPolicy({ provider: "openai", modelId: "gpt-5.5", config }),
    ).toEqual({ runtime: "openclaw", runtimeSource: "implicit" });
    expect(selectAgentHarness({ provider: "openai", modelId: "gpt-5.5", config }).id).toBe(
      "openclaw",
    );
    expect(() =>
      selectAgentHarness({
        provider: "openai",
        modelId: "gpt-5.5",
        config,
        agentHarnessRuntimeOverride: "codex",
      }),
    ).toThrow("custom provider request transport");
  });

  it("fails closed when a pinned harness cannot own every prepared route", () => {
    const pin = { agentHarnessId: "codex" };
    registerAgentHarness({
      id: "codex",
      label: "Codex",
      supports: (ctx) =>
        ctx.modelProvider?.runtimePolicy?.compatibleIds.includes("codex")
          ? { supported: true }
          : { supported: false, reason: "prepared retry route is incompatible" },
      runAttempt: vi.fn(async () => createAttemptResult("codex")),
    });

    expect(() =>
      selectAgentHarnessForPreparedModelProviders({
        provider: "openai",
        modelId: "gpt-5.5",
        modelProviders: [
          {
            api: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            requestTransportOverrides: "none",
            runtimePolicy: { compatibleIds: ["openclaw", "codex"] },
          },
          {
            api: "openai-completions",
            baseUrl: "https://api.openai.com/v1",
            requestTransportOverrides: "none",
            runtimePolicy: { compatibleIds: ["openclaw"] },
          },
        ],
        ...pin,
      }),
    ).toThrow("prepared retry route is incompatible");
  });

  it("uses a declared fallback for an explicit harness across prepared routes", () => {
    const pin = { agentHarnessRuntimeOverride: "codex" };
    registerAgentHarness({
      id: "codex",
      label: "Codex",
      supports: (ctx) =>
        ctx.modelProvider?.requestTransportOverrides === "present"
          ? { supported: false, fallbackRuntime: "openclaw" }
          : { supported: true },
      runAttempt: vi.fn(async () => createAttemptResult("codex")),
    });

    expect(
      selectAgentHarnessForPreparedModelProviders({
        provider: "openai",
        modelId: "gpt-5.6-sol",
        modelProviders: [
          { requestTransportOverrides: "none" },
          { requestTransportOverrides: "present" },
        ],
        ...pin,
      }).id,
    ).toBe("openclaw");
  });

  it("keeps private-QA forced Codex across prepared routes that declare fallback", () => {
    vi.stubEnv("OPENCLAW_BUILD_PRIVATE_QA", "1");
    vi.stubEnv("OPENCLAW_QA_FORCE_RUNTIME", "codex");
    registerAgentHarness({
      id: "codex",
      label: "Codex",
      supports: (ctx) =>
        ctx.modelProvider?.requestTransportOverrides === "present"
          ? { supported: false, fallbackRuntime: "openclaw" }
          : { supported: true },
      runAttempt: vi.fn(async () => createAttemptResult("codex")),
    });

    expect(
      selectAgentHarnessForPreparedModelProviders({
        provider: "openai",
        modelId: "gpt-5.6-sol",
        modelProviders: [
          { requestTransportOverrides: "none" },
          { requestTransportOverrides: "present" },
        ],
      }).id,
    ).toBe("codex");
  });

  it("skips harness compaction preflight for claude-cli runtime sessions", async () => {
    await expect(
      compactSession({
        provider: "anthropic",
        model: "claude-opus-4-7",
        config: agentModelRuntimeConfig("anthropic/claude-opus-4-7", "claude-cli"),
      }),
    ).resolves.toBeUndefined();
  });

  it("skips harness compaction preflight for claude-cli provider sessions", async () => {
    await expect(
      compactSession({
        provider: "claude-cli",
        model: "claude-opus-4-7",
        config: providerRuntimeConfig("claude-cli", "claude-cli"),
      }),
    ).resolves.toBeUndefined();
  });

  it("uses the concrete prepared route without replacing harness auth bootstrap", async () => {
    const compact = registerTestCompactor({
      authBootstrap: "harness",
      supports: (ctx) =>
        ctx.modelProvider?.api === OPENAI_CHATGPT_ROUTE.api &&
        ctx.modelProvider.baseUrl === OPENAI_CHATGPT_ROUTE.baseUrl
          ? { supported: true, priority: 100 }
          : { supported: false },
    });

    await expect(
      compactSession({
        runtimeAuthPlan: {
          providerForAuth: "openai",
          authProfileProviderForAuth: "openai",
          harnessAuthProvider: "openai",
          modelRoute: OPENAI_CHATGPT_ROUTE,
        },
      }),
    ).resolves.toEqual({ ok: true, compacted: false });

    expect(compactAuthMocks.resolveModelAsync).not.toHaveBeenCalled();
    expect(compactAuthMocks.getApiKeyForModelCore).not.toHaveBeenCalled();
    expect(compact).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeAuthPlan: expect.objectContaining({
          modelRoute: OPENAI_CHATGPT_ROUTE,
        }),
      }),
    );
  });

  it("forwards the prepared Platform key through harness-owned compaction", async () => {
    const compact = registerTestCompactor({ authBootstrap: "harness" });

    await expect(
      compactSession({
        resolvedApiKey: "test-key",
        runtimeAuthPlan: {
          providerForAuth: "openai",
          authProfileProviderForAuth: "openai",
          harnessAuthProvider: "openai",
          selectedAuthMode: "api-key",
          modelRoute: OPENAI_PLATFORM_ROUTE,
        },
      }),
    ).resolves.toEqual({ ok: true, compacted: false });

    expect(compact).toHaveBeenCalledWith(
      expect.objectContaining({
        resolvedApiKey: "test-key",
        runtimeAuthPlan: expect.objectContaining({ modelRoute: OPENAI_PLATFORM_ROUTE }),
      }),
    );
  });

  it("skips internal post-context-engine compaction when the harness lacks the private capability", async () => {
    const compact = vi.fn<NonNullable<AgentHarness["compact"]>>(async () => ({
      ok: true,
      compacted: true,
    }));
    registerHarness({
      supports: (ctx) =>
        ctx.provider === "openai" ? { supported: true, priority: 100 } : { supported: false },
      runAttempt: vi.fn(async () => createAttemptResult("codex")),
      compact,
    });

    await expect(
      compactSession(
        {
          agentHarnessId: "codex",
        },
        { nativeCompactionRequest: "after_context_engine" },
      ),
    ).resolves.toBeUndefined();
    expect(compact).not.toHaveBeenCalled();
  });

  it("keeps compaction recoverable when auth profile lookup fails", async () => {
    compactAuthMocks.getApiKeyForModelCore.mockRejectedValue(new Error("missing auth profile"));
    const compact = registerTestCompactor();

    await expect(
      compactSession({
        authProfileId: "deleted-profile",
        agentHarnessId: "codex",
        config: agentModelRuntimeConfig("openai/gpt-5.5", "openclaw"),
      }),
    ).resolves.toEqual({ ok: true, compacted: false });
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact.mock.calls[0]?.[0]).not.toHaveProperty("resolvedApiKey");
    expect(compactAuthMocks.resolveModelAsync).toHaveBeenCalledWith(
      "openai",
      "gpt-5.5",
      expect.any(String),
      expect.any(Object),
      expect.objectContaining({
        authProfileId: "deleted-profile",
        workspaceDir: "/tmp/workspace",
      }),
    );
  });

  it("preserves resolved compaction credentials when model lookup fails", async () => {
    compactAuthMocks.resolveModelAsync.mockRejectedValue(new Error("model lookup unavailable"));
    const compact = registerTestCompactor({ id: "copilot", provider: "local-proxy" });

    await expect(
      compactSession({
        provider: "local-proxy",
        model: "proxy-model",
        resolvedApiKey: "already-resolved",
        agentHarnessId: "copilot",
      }),
    ).resolves.toEqual({ ok: true, compacted: false });

    expect(compactAuthMocks.getApiKeyForModelCore).not.toHaveBeenCalled();
    expect(compact).toHaveBeenCalledWith(
      expect.objectContaining({
        resolvedApiKey: "already-resolved",
      }),
    );
  });

  it("fails closed when route preparation cannot protect harness-owned compaction auth", async () => {
    compactAuthMocks.resolveModelAsync.mockRejectedValue(new Error("model lookup unavailable"));
    const compact = registerTestCompactor({ authBootstrap: "harness" });

    await expect(
      compactSession({
        agentHarnessId: "codex",
        resolvedApiKey: "must-not-reach-ambient-auth",
      }),
    ).rejects.toThrow("refusing harness-owned ambient auth");
    expect(compact).not.toHaveBeenCalled();
  });

  it("lets harness-owned compaction proceed without ambient auth when model lookup fails", async () => {
    compactAuthMocks.resolveModelAsync.mockRejectedValue(new Error("model lookup unavailable"));
    const result = { ok: true, compacted: false, reason: "harness result" } as const;
    const compact = registerTestCompactor({ authBootstrap: "harness", result });

    await expect(compactSession({ agentHarnessId: "codex" })).resolves.toEqual(result);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact.mock.calls[0]?.[0]).not.toHaveProperty("resolvedApiKey");
    expect(compact.mock.calls[0]?.[0]).not.toHaveProperty("runtimeModel");
  });

  it("lets harness-owned compaction proceed without ambient auth when auth preparation fails", async () => {
    compactAuthMocks.resolveModelAsync.mockResolvedValue({
      model: {
        id: "proxy-model",
        provider: "local-proxy",
        api: "openai-responses",
        baseUrl: "https://proxy.example/v1",
      },
    });
    compactAuthMocks.prepareAgentRuntimeAuth.mockImplementationOnce(() => {
      throw new Error("auth preparation unavailable");
    });
    const result = { ok: true, compacted: false, reason: "harness result" } as const;
    const compact = registerTestCompactor({ authBootstrap: "harness", result });

    await expect(compactSession({ agentHarnessId: "codex" })).resolves.toEqual(result);
    expect(compactAuthMocks.prepareAgentRuntimeAuth).toHaveBeenCalled();
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact.mock.calls[0]?.[0]).not.toHaveProperty("resolvedApiKey");
    expect(compact.mock.calls[0]?.[0]).not.toHaveProperty("runtimeModel");
  });

  it("keeps auth-route rematerialization on the caller-owned prepared generation", async () => {
    const cfg = {} as OpenClawConfig;
    const createStores = () => ({ authStorage: {} as never, modelRegistry: {} as never });
    const generationA = createModelGenerationFixture({
      agentDir: generationState.agentDir(),
      workspaceDir: generationState.workspaceDir,
      config: cfg,
      createStores,
      label: "compact-a",
      provider: "local-proxy",
      requestProvider: "local-proxy",
      modelId: "proxy-model",
      runtimeApi: "openai-responses",
    });
    const generationB = createModelGenerationFixture({
      agentDir: generationState.agentDir(),
      workspaceDir: generationState.workspaceDir,
      config: cfg,
      createStores,
      label: "compact-b",
      provider: "local-proxy",
      requestProvider: "local-proxy",
      modelId: "proxy-model",
      runtimeApi: "openai-responses",
    });
    compactAuthMocks.resolveModelAsync.mockImplementation(
      async (_provider, _modelId, _agentDir, _config, options) => {
        const registry = options?.preparedModelRuntime?.pluginRegistry ?? getActivePluginRegistry();
        const label = registry === generationA.pluginRegistry ? "A" : "B";
        return {
          model: {
            provider: "local-proxy",
            id: "proxy-model",
            name: `Runtime ${label}`,
            api: "openai-responses",
            baseUrl: `https://generation-${label.toLowerCase()}.example.test/v1`,
          },
        };
      },
    );
    compactAuthMocks.ensureAuthProfileStoreWithoutExternalProfiles.mockReturnValue(
      createAuthProfileStoreFixture({
        "local-proxy:stale": createApiKeyCredential("local-proxy", "stale-key"),
      }),
    );
    const profilePlan = {
      providerForAuth: "local-proxy",
      authProfileProviderForAuth: "local-proxy",
      forwardedAuthProfileId: "local-proxy:stale",
      forwardedAuthProfileSource: "auto" as const,
      selectedAuthMode: "api_key" as const,
    };
    const directPlan = {
      providerForAuth: "local-proxy",
      authProfileProviderForAuth: "local-proxy",
      selectedAuthMode: "api_key" as const,
    };
    compactAuthMocks.prepareAgentRuntimeAuth.mockReturnValueOnce({
      plan: profilePlan,
      attempts: [
        {
          kind: "profile" as const,
          profileId: "local-proxy:stale",
          plan: profilePlan,
          allowAuthProfileFallback: false,
        },
        { kind: "direct" as const, plan: directPlan, requiresPriorProfileAttempt: true },
      ],
    });
    compactAuthMocks.getApiKeyForModelCore.mockImplementation(async (params) => {
      if (params.profileId === "local-proxy:stale") {
        publishCurrentModelGeneration(generationB);
        throw new Error("stale profile");
      }
      return { apiKey: "direct-key", source: "direct", mode: "api-key" };
    });
    await withOwnedHarnessGeneration(
      generationA,
      () => registerTestCompactor({ id: "copilot", provider: "local-proxy" }),
      async (compact) => {
        const options = { preparedModelRuntime: generationA.preparedModelRuntime };
        await expect(
          compactSession(
            {
              config: cfg,
              provider: "local-proxy",
              model: "proxy-model",
              agentHarnessId: "copilot",
            },
            options,
          ),
        ).resolves.toEqual({ ok: true, compacted: false });

        expect(getActivePluginRegistry()).toBe(generationB.pluginRegistry);
        expect(compactAuthMocks.resolveModelAsync).toHaveBeenCalledTimes(2);
        expect(compact).toHaveBeenCalledWith(
          expect.objectContaining({
            resolvedApiKey: "direct-key",
            runtimeModel: expect.objectContaining({
              name: "Runtime A",
              api: "openai-responses",
              baseUrl: "https://generation-a.example.test/v1",
            }),
          }),
        );
      },
    );
  });

  it("does not compact a selected plugin harness through OpenClaw when the plugin has no compactor", async () => {
    registerFailingCodexHarness();

    await expect(
      compactSession({
        provider: "codex",
        agentHarnessId: "codex",
      }),
    ).resolves.toEqual({
      ok: false,
      compacted: false,
      reason: 'Agent harness "codex" does not support compaction.',
      failure: { reason: "unsupported_harness_compaction" },
    });
  });

  it("keeps compaction policy separate from an omitted execution key", async () => {
    const sessionKey = undefined;
    const compact = registerTestCompactor();

    await expect(
      compactSession({
        sessionKey,
        sandboxSessionKey: "agent:strict:main",
        agentId: "main",
        config: agentModelRuntimeConfig("openai/gpt-5.5", "codex", "strict"),
      }),
    ).resolves.toEqual({ ok: true, compacted: false });
    expect(compact).toHaveBeenCalledTimes(1);
    expect(compact.mock.calls[0]?.[0]).toMatchObject({ agentId: "main" });
  });

  it("keeps explicit agent id for non-agent sandbox policy keys during compaction preflight", async () => {
    const compact = registerTestCompactor();

    await expect(
      compactSession({
        sessionKey: "agent:strict:main",
        sandboxSessionKey: "global",
        agentId: "strict",
        config: agentModelRuntimeConfig("openai/gpt-5.5", "codex", "strict"),
      }),
    ).resolves.toEqual({ ok: true, compacted: false });
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it("returns OpenClaw for an explicit provider-owned CLI runtime alias", () => {
    const provider = "anthropic",
      modelId = "sonnet-4.6",
      alias = "claude-cli";
    expect(
      selectAgentHarness({
        provider,
        modelId,
        agentHarnessRuntimeOverride: alias,
      }).id,
    ).toBe("openclaw");
  });

  it("still throws MissingAgentHarnessError for an explicit CLI alias owned by another provider", () => {
    expect(() =>
      selectAgentHarness({
        provider: "anthropic",
        modelId: "sonnet-4.6",
        agentHarnessRuntimeOverride: "google-gemini-cli",
      }),
    ).toThrow('Requested agent harness "google-gemini-cli" is not registered');
  });
});
