import { resolveAgentHarnessRouteRejection } from "openclaw/plugin-sdk/agent-harness-registration";
import type {
  AgentHarnessV3,
  AgentHarnessCompactParams,
  AgentHarnessNativeCompaction,
  AgentHarnessNativeCompactionParams,
  ContextEngineHostCapability,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { resolvePluginConfigObject } from "openclaw/plugin-sdk/plugin-config-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  CODEX_NATIVE_TOOL_REQUIREMENTS,
  CODEX_TOOL_POLICY_SAFE_DENY_NAMES,
} from "./native-tool-policy.js";
import { readCodexPluginConfig as readWorkerPluginConfig } from "./src/app-server/config-parsing.js";
import { resolveArgs } from "./src/app-server/config-utils.js";
import { ownsCodexAppServerProcess } from "./src/app-server/launch-args.js";
import { hasManagedCodexAppServerBinary } from "./src/app-server/managed-binary.js";
import { readCodexRuntimeModelId } from "./src/app-server/model-runtime.js";
import { sessionBindingIdentity } from "./src/app-server/session-binding-record.js";
import type { CodexAppServerBindingStore } from "./src/app-server/session-binding.js";
import { codexBuildSymbol } from "./src/build-state.js";
import { resolveCodexWorkerAppServerCommand } from "./src/node-app-server-command.js";
import type { CodexSessionCatalogControlFactory } from "./src/session-catalog-types.js";

const loadUpstreamSessionFork = createLazyRuntimeModule(
  () => import("./src/app-server/upstream-session-fork.js"),
);
const loadAuthBinding = createLazyRuntimeModule(() => import("./src/app-server/auth-binding.js"));
const loadRuntimeArtifact = createLazyRuntimeModule(
  () => import("./src/app-server/runtime-artifact.js"),
);
const loadRuntimeArtifactConnection = createLazyRuntimeModule(
  () => import("./src/app-server/runtime-artifact-connection.js"),
);
const loadAppServerConfig = createLazyRuntimeModule(() => import("./src/app-server/config.js"));
const loadUsage = createLazyRuntimeModule(() => import("./src/app-server/usage.js"));
const loadModelCatalog = createLazyRuntimeModule(() => import("./src/app-server/model-catalog.js"));
const loadEffectiveMcpCatalog = createLazyRuntimeModule(
  () => import("./src/app-server/effective-mcp-catalog.js"),
);
const loadNativeSubagentRoster = createLazyRuntimeModule(
  () => import("./src/app-server/native-subagent-roster.js"),
);
const loadRunAttempt = createLazyRuntimeModule(() => import("./src/app-server/run-attempt.js"));
const loadCyberFailover = createLazyRuntimeModule(
  () => import("./src/app-server/cyber-failover.js"),
);
const loadCyberFailoverNotice = createLazyRuntimeModule(
  () => import("./src/app-server/cyber-failover-notice.js"),
);
const loadAccessProgram = createLazyRuntimeModule(
  () => import("./src/app-server/access-program.js"),
);
const loadSimpleCompletionRuntime = createLazyRuntimeModule(
  () => import("openclaw/plugin-sdk/simple-completion-runtime"),
);
const loadIsolatedCompletion = createLazyRuntimeModule(
  () => import("./src/app-server/isolated-completion.js"),
);
const loadConfigParsing = createLazyRuntimeModule(
  () => import("./src/app-server/config-parsing.js"),
);
const loadScheduledAppAuthority = createLazyRuntimeModule(
  () => import("./src/app-server/scheduled-app-authority.js"),
);
const loadSettledTurnFinalizer = createLazyRuntimeModule(
  () => import("./src/app-server/settled-turn-finalizer.js"),
);
const loadSideQuestion = createLazyRuntimeModule(() => import("./src/app-server/side-question.js"));
const loadCompact = createLazyRuntimeModule(() => import("./src/app-server/compact.js"));
const loadSessionCancellation = createLazyRuntimeModule(
  () => import("./src/app-server/session-cancellation.js"),
);
const loadSessionRetirement = createLazyRuntimeModule(
  () => import("./src/app-server/session-retirement.js"),
);
const loadSessionBinding = createLazyRuntimeModule(
  () => import("./src/app-server/session-binding.js"),
);

const DEFAULT_CODEX_HARNESS_PROVIDER_IDS = ["codex", "openai"];

function requireCodexCompactionCapabilities<T extends AgentHarnessCompactParams>(
  params: T & Partial<Pick<AgentHarnessCompactParams<2>, "hostCapabilities">>,
): T & Pick<AgentHarnessCompactParams<2>, "hostCapabilities"> {
  const capabilities = params.hostCapabilities;
  if (
    capabilities?.kind !== "agent-harness-host-capability" ||
    capabilities.version !== 1 ||
    typeof capabilities.assertActive !== "function" ||
    typeof capabilities.retainSourceAuthority !== "function"
  ) {
    throw new Error(
      "This host did not provide compaction source authority. Update OpenClaw before compacting this session.",
    );
  }
  capabilities.assertActive();
  return { ...params, hostCapabilities: capabilities };
}
const CODEX_APP_SERVER_CONTEXT_ENGINE_HOST_CAPABILITIES = [
  "bootstrap",
  "assemble-before-prompt",
  "after-turn",
  "maintain",
  "compact",
  "runtime-llm-complete",
  "thread-bootstrap-projection",
] as const satisfies readonly ContextEngineHostCapability[];

type CodexAppServerAgentHarnessOptions = {
  id?: string;
  label?: string;
  providerIds?: Iterable<string>;
  pluginConfig?: unknown;
  resolvePluginConfig?: () => unknown;
  resolveConfig?: () => OpenClawConfig | undefined;
  runtime?: PluginRuntime;
  bindingStore: CodexAppServerBindingStore;
  sessionCatalogControlFactory?: CodexSessionCatalogControlFactory;
};

async function disposeSharedCodexAppServerClients(version?: string): Promise<void> {
  const dispose: unknown = Reflect.get(
    globalThis,
    codexBuildSymbol("openclaw.codexAppServerClientDisposer", version),
  );
  if (typeof dispose === "function") {
    await dispose();
  }
}

export async function retireCodexAppServerBuild({
  packageVersion,
}: {
  packageVersion: string;
}): Promise<void> {
  await disposeSharedCodexAppServerClients(packageVersion);
  const state: unknown = Reflect.get(
    globalThis,
    codexBuildSymbol("openclaw.codexAppServerClientState", packageVersion),
  );
  if (
    state &&
    typeof state === "object" &&
    "liveClients" in state &&
    state.liveClients instanceof Set &&
    state.liveClients.size > 0
  ) {
    throw new Error("The previous Codex app-server transport is still live.");
  }
}

export function createCodexAppServerAgentHarness(
  options: CodexAppServerAgentHarnessOptions,
): AgentHarnessV3 {
  const harnessRuntimeId = options?.id ?? "codex";
  const normalizedHarnessRuntimeId = harnessRuntimeId.trim().toLowerCase();
  const providerIds = [
    ...new Set(
      [...(options.providerIds ?? DEFAULT_CODEX_HARNESS_PROVIDER_IDS)].map((id) =>
        id.trim().toLowerCase(),
      ),
    ),
  ];
  const registrationAppServer = readWorkerPluginConfig(
    options.pluginConfig ?? options.resolvePluginConfig?.(),
  ).appServer;
  const availability =
    (registrationAppServer?.transport ?? "stdio") !== "stdio" ||
    registrationAppServer?.workerHostedCloud === true ||
    Boolean(
      registrationAppServer?.command?.trim() || process.env.OPENCLAW_CODEX_APP_SERVER_BIN?.trim(),
    ) ||
    hasManagedCodexAppServerBinary()
      ? { supported: true as const, priority: 100 }
      : {
          supported: false as const,
          reason:
            "no native Codex app-server binary is available; install Codex or configure appServer.command for a native build",
        };
  const resolveAttemptPluginConfig = (config: OpenClawConfig | undefined) =>
    resolvePluginConfigObject(config, "codex") ??
    options.resolvePluginConfig?.() ??
    options.pluginConfig;
  const recordingAccount = Symbol.for("openclaw.internal.recording-account.v1");
  const recordingAccountFor = (config?: OpenClawConfig): "chatgpt" | undefined => {
    const { appServer } = readWorkerPluginConfig(resolveAttemptPluginConfig(config));
    return appServer?.homeScope !== "user" &&
      !ownsCodexAppServerProcess({
        transport: appServer?.transport ?? "stdio",
        args: resolveArgs(appServer?.args, process.env.OPENCLAW_CODEX_APP_SERVER_ARGS),
      })
      ? "chatgpt"
      : undefined;
  };
  const routeSupport = {
    runtimeId: normalizedHarnessRuntimeId,
    runtimeName: "Codex",
    providerIds,
    routeOptionalProviderIds: ["codex"],
    unobservedModelProvider: normalizedHarnessRuntimeId === "codex" ? "openai" : undefined,
    acceptsNativeCommand: options.providerIds === undefined,
    availability,
    get [recordingAccount]() {
      return recordingAccountFor();
    },
    resolveRecordingAccount: recordingAccountFor,
    supportsPrivateWorkspace(config: OpenClawConfig) {
      const { appServer } = readWorkerPluginConfig(resolveAttemptPluginConfig(config));
      return (
        appServer?.homeScope !== "user" &&
        !appServer?.workerHostedCloud &&
        !appServer?.remoteWorkspaceRoot &&
        ownsCodexAppServerProcess({
          transport: appServer?.transport ?? "stdio",
          args: resolveArgs(appServer?.args, process.env.OPENCLAW_CODEX_APP_SERVER_ARGS),
        })
      );
    },
  };
  const sessionCatalogControlFactory = options.sessionCatalogControlFactory;
  const sessionRuntime = options.runtime;
  let modelCatalog:
    | ReturnType<
        typeof import("./src/app-server/model-catalog.js").createCodexAppServerModelCatalog
      >
    | undefined;
  let disposed = false;
  const resolveIsolatedCompletionRuntime: NonNullable<
    AgentHarnessV3["resolveIsolatedCompletionRuntime"]
  > = () => "self";
  const assertOwnershipCurrent = (params: { assertCurrent: () => void }) => {
    params.assertCurrent();
    if (disposed) {
      throw new Error("Codex agent harness is disposed");
    }
  };
  const projectOwnership = (
    binding: ReturnType<CodexAppServerBindingStore["read"]>,
  ): ReturnType<NonNullable<AgentHarnessV3["resolveSessionRuntimeOwnership"]>> =>
    binding?.preserveNativeModel === true
      ? {
          model: "native",
          auth: binding.connectionScope === "supervision" ? "native" : "host",
          ...(binding.model?.trim() && binding.modelProvider
            ? { modelRef: { provider: binding.modelProvider, model: binding.model } }
            : {}),
        }
      : undefined;
  const harness: AgentHarnessV3 = {
    id: harnessRuntimeId,
    attemptContractVersion: 3,
    label: options?.label ?? "Codex agent harness",
    autoSelection: { providerIds },
    routeSupport,
    cloudPlacement: {
      mode: "remote-exec",
      devicePlacement: {
        requiredNodeCommands: [
          registrationAppServer?.workerHostedCloud === true
            ? resolveCodexWorkerAppServerCommand(process.env, true)
            : "codex.exec-server.stdio.v1",
        ],
        consumesWorkerSlot: false,
      },
    },
    delegatedExecutionPluginIds: ["voice-call"],
    contextEngineHostCapabilities: CODEX_APP_SERVER_CONTEXT_ENGINE_HOST_CAPABILITIES,
    conversationToolPolicySupport: "exact",
    nativeModelPolicySupport: "exact",
    promptProjection: "external",
    conversationToolPolicySafeDenyTools: CODEX_TOOL_POLICY_SAFE_DENY_NAMES,
    conversationToolPolicyNativeTools: CODEX_NATIVE_TOOL_REQUIREMENTS,
    deliveryDefaults: {
      visibleReplies: "message_tool",
    },
    authBootstrap: "harness",
    resolveScheduledAuthProfileId: async (authority) => {
      const { resolveScheduledCodexAppAuthProfileId } = await loadScheduledAppAuthority();
      return resolveScheduledCodexAppAuthProfileId(authority);
    },
    resolveIsolatedCompletionRuntime,
    resolveSessionRuntimeOwnership: (params) => {
      assertOwnershipCurrent(params);
      const identity = sessionBindingIdentity(params);
      let binding = options.bindingStore.read(identity);
      if (!binding) {
        const previousSessionId = params.readPreviousSessionId?.();
        binding = previousSessionId
          ? options.bindingStore.read({ ...identity, sessionId: previousSessionId })
          : undefined;
      }
      assertOwnershipCurrent(params);
      return projectOwnership(binding);
    },
    resolveSessionRuntimeOwnershipAsync: async (params) => {
      const assertCurrent = () => assertOwnershipCurrent(params);
      assertCurrent();
      const identity = sessionBindingIdentity(params);
      let binding = await options.bindingStore.readAsync(identity);
      assertCurrent();
      if (!binding) {
        const previousSessionId = await params.readPreviousSessionId();
        assertCurrent();
        binding = previousSessionId
          ? await options.bindingStore.readAsync({ ...identity, sessionId: previousSessionId })
          : undefined;
      }
      assertCurrent();
      return projectOwnership(binding);
    },
    ...(sessionCatalogControlFactory && sessionRuntime
      ? {
          sessionForkV2: {
            executionEnvironment: "host-only" as const,
            upstreamKinds: ["codex-app-server"] as const,
            fork: async (params) => {
              const { forkCodexUpstreamSession } = await loadUpstreamSessionFork();
              return await forkCodexUpstreamSession(params, {
                bindingStore: options.bindingStore,
                controlFactory: sessionCatalogControlFactory,
                harnessRuntimeId,
                resolveConfig: options.resolveConfig,
                runtime: sessionRuntime,
              });
            },
          },
        }
      : {}),
    authBinding: {
      fingerprint: async (params) => {
        const { fingerprintCodexAppServerAuthBinding } = await loadAuthBinding();
        return fingerprintCodexAppServerAuthBinding(params);
      },
    },
    runtimeArtifact: {
      validate: async (binding) => {
        const { validateCodexAppServerRuntimeArtifact } = await loadRuntimeArtifact();
        const { isCodexConfiguredConnectionArtifact } = await loadRuntimeArtifactConnection();
        if (!isCodexConfiguredConnectionArtifact(binding.id)) {
          return validateCodexAppServerRuntimeArtifact(binding);
        }
        const { readCodexPluginConfig, resolveCodexAppServerRuntimeOptions } =
          await loadAppServerConfig();
        return validateCodexAppServerRuntimeArtifact(
          binding,
          undefined,
          resolveCodexAppServerRuntimeOptions({
            pluginConfig: readCodexPluginConfig(
              resolveAttemptPluginConfig(options.resolveConfig?.()),
            ),
          }).start,
        );
      },
    },
    fetchUsageSnapshot: async (ctx) => {
      const { fetchCodexAppServerUsageSnapshot } = await loadUsage();
      return await fetchCodexAppServerUsageSnapshot(ctx, {
        pluginConfig: options?.resolvePluginConfig?.() ?? options?.pluginConfig,
      });
    },
    loadModelCatalog: async (params) => {
      const { createCodexAppServerModelCatalog } = await loadModelCatalog();
      if (disposed) {
        return { entries: [] };
      }
      modelCatalog ??= createCodexAppServerModelCatalog(harnessRuntimeId);
      return await modelCatalog.load(params, resolveAttemptPluginConfig(params.config));
    },
    readModelCatalogReadiness: (params) =>
      modelCatalog?.read(params, resolveAttemptPluginConfig(params.config)),
    filterModelServiceTiers: ({ config, serviceTiers }) => {
      const appServer = asOptionalRecord(
        asOptionalRecord(resolveAttemptPluginConfig(config))?.appServer,
      );
      return appServer?.enableUltrafast === false
        ? serviceTiers.filter((tier) => tier !== "ultrafast")
        : serviceTiers;
    },
    acquireMcpAppRuntime: async (params) => {
      const { acquireCodexMcpAppRuntime } = await loadEffectiveMcpCatalog();
      if (disposed) {
        return undefined;
      }
      params.assertCurrent();
      return await acquireCodexMcpAppRuntime(params, {
        bindingStore: options.bindingStore,
        pluginConfig: resolveAttemptPluginConfig(params.config),
      });
    },
    readNativeSubagents: async (params) => {
      const { readCodexNativeSubagents } = await loadNativeSubagentRoster();
      assertOwnershipCurrent(params);
      return await readCodexNativeSubagents(
        { ...params, assertCurrent: () => assertOwnershipCurrent(params) },
        { bindingStore: options.bindingStore },
      );
    },
    loadMcpToolCatalog: async (params) => {
      const { loadCodexEffectiveMcpCatalog } = await loadEffectiveMcpCatalog();
      return await loadCodexEffectiveMcpCatalog(params, { bindingStore: options.bindingStore });
    },
    supports: (ctx) => {
      const unsupported = (reason: string) => ({ supported: false as const, reason });
      const rejected = resolveAgentHarnessRouteRejection(ctx, routeSupport);
      if (rejected) {
        return rejected;
      }
      const preparedAuth = ctx.modelProvider?.preparedAuth;
      if (preparedAuth?.requirement === "subscription") {
        const reproducibleSubscription =
          preparedAuth.source === "profile" &&
          (preparedAuth.mode === "oauth" || preparedAuth.mode === "token");
        if (!reproducibleSubscription) {
          return unsupported("Codex subscription auth requires a prepared OAuth or token profile");
        }
      } else if (preparedAuth?.requirement === "api-key") {
        const reproducibleApiKey =
          preparedAuth.source !== "none" &&
          preparedAuth.source !== "harness" &&
          (preparedAuth.mode === "api-key" || preparedAuth.mode === "api_key");
        if (!reproducibleApiKey) {
          return unsupported("Codex Platform auth requires a prepared API key");
        }
      }
      return availability;
    },
    runAttempt: async (params) => {
      const { runCodexAppServerAttempt } = await loadRunAttempt();
      const {
        planCodexCyberEscalation,
        readCodexCyberAttemptVerdict,
        recordCodexCyberTargetUnavailable,
        reserveCodexCyberProbe,
        resolveCodexCyberFailoverConfig,
      } = await loadCyberFailover();
      const { emitCodexCyberNotice } = await loadCyberFailoverNotice();
      const pluginConfig = resolveAttemptPluginConfig(params.config);
      const attemptModel = readCodexRuntimeModelId(params.model, params.modelId);
      const runAttemptOnModel = (model: string, isRetry = false) =>
        runCodexAppServerAttempt(
          isRetry
            ? {
                ...params,
                cyberAccessProgram: "daybreak_blue",
                suppressNextUserMessagePersistence: true,
              }
            : params,
          {
            bindingStore: options.bindingStore,
            pluginConfig,
            runtime: sessionRuntime,
            runtimeModelId: model,
            nativeHookRelay: { enabled: true },
          },
        );

      const { resolveCodexCyberAccessProgram, CodexAccessProgramUnavailableError } =
        await loadAccessProgram();
      const cyberFailover = resolveCodexCyberFailoverConfig(pluginConfig);
      const workspace = { agentId: params.agentId, authProfileId: params.authProfileId };
      const result = await runAttemptOnModel(attemptModel);
      const refusal = readCodexCyberAttemptVerdict(result);
      if (!refusal.cyberRefused || params.cyberAccessProgram !== undefined) {
        return result;
      }
      const plan = planCodexCyberEscalation({
        config: cyberFailover,
        currentModel: attemptModel,
        currentAccessProgram: resolveCodexCyberAccessProgram(params),
        replaySafe: refusal.replaySafe,
        workspace,
      });
      if (plan.kind !== "escalate") {
        if (plan.reason === "target_unavailable") {
          await emitCodexCyberNotice(params, {
            state: "unavailable",
            model: attemptModel,
            fallbackModel: attemptModel,
          });
        }
        return result;
      }
      const releaseProbe = reserveCodexCyberProbe({ model: plan.model, workspace });
      let escalated: Awaited<ReturnType<typeof runCodexAppServerAttempt>>;
      try {
        escalated = await runAttemptOnModel(plan.model, true);
      } catch (error) {
        if (!(error instanceof CodexAccessProgramUnavailableError)) {
          throw error;
        }
        await emitCodexCyberNotice(params, {
          state: "unavailable",
          model: attemptModel,
          fallbackModel: plan.model,
        });
        return result;
      } finally {
        releaseProbe();
      }
      const outcome = readCodexCyberAttemptVerdict(escalated);
      if (outcome.unavailable) {
        recordCodexCyberTargetUnavailable({
          model: plan.model,
          workspace,
          cooloffMs: cyberFailover.cooloffMs,
        });
      }
      if (outcome.answered || outcome.unavailable) {
        await emitCodexCyberNotice(params, {
          state: outcome.answered ? "escalated" : "unavailable",
          model: attemptModel,
          fallbackModel: plan.model,
        });
      }
      if (
        outcome.unavailable &&
        outcome.replaySafe &&
        escalated.terminal.kind === "failed" &&
        escalated.toolMetas.length === 0
      ) {
        return result;
      }
      return escalated;
    },
    runIsolatedCompletionV2: async (params) => {
      const { resolveMergedModelProviderConfig } =
        await import("openclaw/plugin-sdk/provider-catalog-shared");
      if (
        resolveMergedModelProviderConfig(params.config, params.provider)?.auth === "native-command"
      ) {
        throw new Error(
          "Native command auth currently requires an ordinary Codex session, not isolated completion.",
        );
      }
      const { runCodexIsolatedCompletion } = await loadIsolatedCompletion();
      const { readCodexPluginConfig } = await loadConfigParsing();
      return runCodexIsolatedCompletion(params, {
        pluginConfig: readCodexPluginConfig(resolveAttemptPluginConfig(params.config)),
      });
    },
    runIsolatedCompletion: async (params) => {
      const { resolveMergedModelProviderConfig } =
        await import("openclaw/plugin-sdk/provider-catalog-shared");
      if (
        resolveMergedModelProviderConfig(params.config, params.provider)?.auth === "native-command"
      ) {
        throw new Error(
          "Native command auth currently requires an ordinary Codex session, not isolated completion.",
        );
      }
      const { runHostPreparedIsolatedCompletion } = await loadSimpleCompletionRuntime();
      return runHostPreparedIsolatedCompletion({
        ...params,
        authorization: {
          owner: "host",
          model: params.model,
          auth: params.auth,
          sourceAuthFingerprint: params.sourceAuthFingerprint,
        },
      });
    },
    finalizeSettledTurn: async (params) => {
      const { runCodexSettledTurnFinalization } = await loadSettledTurnFinalizer();
      const { readCodexPluginConfig } = await loadConfigParsing();
      return runCodexSettledTurnFinalization(params, {
        pluginConfig: readCodexPluginConfig(
          options.resolvePluginConfig?.() ?? options.pluginConfig,
        ),
      });
    },
    runSideQuestion: async (params) => {
      const { runCodexAppServerSideQuestion } = await loadSideQuestion();
      return runCodexAppServerSideQuestion(params, {
        bindingStore: options.bindingStore,
        pluginConfig: options?.resolvePluginConfig?.() ?? options?.pluginConfig,
        runtime: sessionRuntime,
        runtimeModelId: readCodexRuntimeModelId(params.runtimeModel, params.model),
        nativeHookRelay: { enabled: true },
      });
    },
    compact: async (params) => {
      const admittedParams = requireCodexCompactionCapabilities(params);
      const { maybeCompactCodexAppServerSession } = await loadCompact();
      const { readCodexPluginConfig } = await loadConfigParsing();
      return maybeCompactCodexAppServerSession(admittedParams, {
        bindingStore: options.bindingStore,
        pluginConfig: readCodexPluginConfig(
          options.resolvePluginConfig?.() ?? options.pluginConfig,
        ),
      });
    },
    withDescendantCancellation: async (params, run) => {
      const { withCodexSessionDescendantCancellation } = await loadSessionCancellation();
      params.assertCurrent();
      return withCodexSessionDescendantCancellation(options.bindingStore, params, run);
    },
    withSessionDeletion: async (params, run) => {
      const { withCodexAppServerSessionDeletion } = await loadSessionRetirement();
      params.assertCurrent();
      return withCodexAppServerSessionDeletion(options.bindingStore, params, run);
    },
    withSessionContextReset: async (params, run) => {
      const { withCodexAppServerSessionContextReset } = await loadSessionRetirement();
      params.assertCurrent();
      return withCodexAppServerSessionContextReset(options.bindingStore, params, run);
    },
    reset: async (params) => {
      if (params.sessionId && params.reason !== "deleted") {
        const [
          { reclaimCurrentCodexSessionGeneration },
          { retireCodexAppServerSessionGeneration },
        ] = await Promise.all([loadSessionBinding(), loadSessionRetirement()]);
        const identity = sessionBindingIdentity({
          agentId: params.agentId,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
        });
        const resetGeneration = () =>
          retireCodexAppServerSessionGeneration({
            bindingStore: options.bindingStore,
            identity,
            mode: "reset",
          });
        let reset = await resetGeneration();
        if (reset === "conflict") {
          const reclaimed = await reclaimCurrentCodexSessionGeneration({
            bindingStore: options.bindingStore,
            identity,
            config: options.resolveConfig?.(),
          });
          if (reclaimed) {
            reset = await resetGeneration();
          }
        }
        if (reset === "conflict") {
          throw new Error(
            `Codex binding generation changed before session ${params.sessionId} could reset`,
          );
        }
      }
    },
    dispose: async () => {
      disposed = true;
      modelCatalog?.dispose();
      await disposeSharedCodexAppServerClients();
    },
  };
  return harness;
}

export function createCodexAppServerNativeCompaction(
  options: Pick<
    CodexAppServerAgentHarnessOptions,
    "bindingStore" | "pluginConfig" | "resolvePluginConfig"
  >,
): AgentHarnessNativeCompaction {
  return async (params) => {
    const admittedParams: AgentHarnessNativeCompactionParams<2> =
      requireCodexCompactionCapabilities(params);
    const { maybeCompactCodexAppServerSession } = await loadCompact();
    const { readCodexPluginConfig } = await loadConfigParsing();
    return maybeCompactCodexAppServerSession(admittedParams, {
      bindingStore: options.bindingStore,
      pluginConfig: readCodexPluginConfig(options.resolvePluginConfig?.() ?? options.pluginConfig),
      allowNonManualNativeRequest: true,
      nativeCompactionRequest: admittedParams.nativeCompactionRequest,
    });
  };
}
