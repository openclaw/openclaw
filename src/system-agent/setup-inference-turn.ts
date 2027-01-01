import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import {
  type AgentRunResultView,
  extractAgentRunTerminalError,
  extractAgentRunText,
} from "../agents/agent-run-result.js";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { CONNECTION_CHECK_PROMPT } from "../agents/connection-check.js";
import type { AgentExecutionAuthBinding } from "../agents/execution-auth-binding.js";
import { UnresolvedModelError } from "../agents/failover/error.js";
import { hasLongWindowRateLimitEvidence } from "../agents/failover/retry-evidence.js";
import {
  requiresAgentHarnessPluginSelection,
  resolveAgentHarnessOwnerPluginIds,
  resolveSelectedAgentHarnessRuntime,
  type AgentHarnessPluginSelection,
} from "../agents/harness/runtime-plugin-load-plan.js";
import { loadAgentRuntimePluginRegistryHandle } from "../agents/runtime-plugins.js";
import { SessionManager } from "../agents/sessions/index.js";
import { formatRecoveryCommand } from "../cli/command-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { clearAgentRunContext } from "../infra/agent-run-registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { loadInstalledPluginIndexInstallRecords } from "../plugins/installed-plugin-index-record-reader.js";
import { loadInstalledPluginIndex } from "../plugins/installed-plugin-index.js";
import { createPluginCache, withPluginCache, type PluginCache } from "../plugins/plugin-cache.js";
import { resolvePluginMetadataSnapshotAsync } from "../plugins/plugin-metadata-snapshot.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { getPluginRegistryForContext } from "../plugins/runtime/gateway-request-scope.js";
import {
  runOutsidePluginRuntimeGenerationScope,
  withPluginRuntimeGenerationScope,
} from "../plugins/runtime/generation-scope.js";
import { getPluginRuntimeLoadContext } from "../plugins/runtime/load-context.js";
import type { RuntimeEnv } from "../runtime.js";
import {
  projectInferenceRoute,
  resolveSystemAgentConfiguredRouteFromConfig,
  type SystemAgentConfigSnapshot,
  type SystemAgentConfiguredRoute,
} from "./inference-route.js";
import { isLocalSystemAgentRoute } from "./route-locality.js";
import {
  type BoundVerifySetupInferenceResult,
  describeSetupInferenceError,
  invalidSetupConfigError,
  parseInferenceRef,
  redactSetupInferenceError,
  resolveSetupInferenceWinnerError,
  resolveSetupContextShortfall,
  resolveToolFreeCliSetupError,
  SETUP_INFERENCE_REMOTE_TEST_TIMEOUT_MS,
  SETUP_INFERENCE_TEST_TIMEOUT_MS,
  throwIfSetupInferenceCancelled,
  type SetupInferenceFailureStatus,
  SetupInferenceOwnerDriftError,
  setupInferenceLog,
  type VerifySetupInferenceResult,
} from "./setup-inference-core.js";
import {
  registerHiddenSetupInferenceProbeRun,
  runSetupInferenceProbeWork,
  type SetupTurnFailure,
  type SetupTurnSuccess,
} from "./setup-inference-probe-work.js";
import { resolveSetupInferenceProfileError } from "./setup-inference-profile.js";
import { createSystemAgentUserTurnRecorder } from "./user-turn-transcript.js";
import {
  captureSystemAgentOwnerPluginArtifacts,
  createSystemAgentVerifiedInferenceBinding,
  hasCurrentSystemAgentOwnerPluginArtifacts,
  resolveSystemAgentVerifiedInferenceRoute,
  type SystemAgentOwnerPluginArtifactSnapshot,
  type SystemAgentVerifiedInferenceBinding,
} from "./verified-inference.js";

export async function runSetupInferenceTurn(params: {
  route: SystemAgentConfiguredRoute;
  prompt?: string;
  timeoutMs?: number;
  requireExecutionOwner: boolean;
  unresolvedModelError?: string;
  assertSourceCurrent?: () => void;
  signal?: AbortSignal;
  runtime?: RuntimeEnv;
}): Promise<SetupTurnSuccess | SetupTurnFailure> {
  const { route } = params;
  const runId = `probe-setup-inference-${randomUUID()}`;
  const sessionKey = `agent:${route.agentId}:setup-inference:incognito-${runId}`;
  const timeoutMs =
    params.timeoutMs ??
    (route.runner === "embedded" &&
    (!route.agentHarnessRuntimeOverride || route.agentHarnessRuntimeOverride === "openclaw") &&
    !isLocalSystemAgentRoute(route)
      ? SETUP_INFERENCE_REMOTE_TEST_TIMEOUT_MS
      : SETUP_INFERENCE_TEST_TIMEOUT_MS);
  const started = Date.now();
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-setup-inference-"));
  const failed = (status: SetupInferenceFailureStatus, error: string): SetupTurnFailure => {
    setupInferenceLog.warn("Inference setup check failed.", {
      event: "setup_inference_probe_failed",
      provider: route.provider,
      model: route.model,
      runner: route.runner,
      runId,
      phase: "response",
      status,
      timeoutMs,
      durationMs: Date.now() - started,
    });
    return {
      ok: false,
      status,
      error:
        status === "timeout"
          ? "The setup response check timed out. Retry setup, or choose another model or runtime. No default model was changed."
          : status === "rate_limit" && hasLongWindowRateLimitEvidence(error)
            ? "The model check failed because your usage limit with this provider is used up. Try again after it resets, add credits with the provider, or connect another one."
            : status === "rate_limit"
              ? "The model check failed because the provider is busy or limiting requests. Wait a few minutes, then try again."
              : error,
    };
  };
  const preparedRunAdmission = prepareSystemAgentRunAdmission(
    route.runConfig,
    runId,
    route.agentId,
    "system-agent.setup-inference",
    params.assertSourceCurrent,
  );
  let successfulAuth: AgentExecutionAuthBinding | undefined;
  const prompt = params.prompt ?? CONNECTION_CHECK_PROMPT;
  const shared = {
    preparedRunAdmission,
    sessionId: runId,
    sessionKey,
    sessionManager: SessionManager.inMemory(workspaceDir),
    agentId: route.agentId,
    trigger: "manual" as const,
    sessionFile: `in-memory:${runId}`,
    workspaceDir,
    agentDir: route.agentDir,
    config: route.runConfig,
    prompt,
    userTurnTranscriptRecorder: createSystemAgentUserTurnRecorder(prompt),
    provider: route.provider,
    model: route.model,
    timeoutMs,
    runId,
    messageChannel: "openclaw",
    messageProvider: "openclaw",
    disableTools: true,
    ...(route.authProfileId ? { authProfileId: route.authProfileId } : {}),
    onSuccessfulAuthBinding: (binding: AgentExecutionAuthBinding) => {
      successfulAuth = binding;
    },
    ...(params.signal ? { abortSignal: params.signal } : {}),
  };
  try {
    const assertCurrent = () =>
      throwIfSetupInferenceCancelled({
        signal: params.signal,
        assertCurrent: params.assertSourceCurrent,
      });
    assertCurrent();
    registerHiddenSetupInferenceProbeRun(runId, route.agentId, sessionKey);
    const cliError = await resolveToolFreeCliSetupError(route);
    if (cliError) {
      return failed("unavailable", cliError);
    }
    const profileError = await resolveSetupInferenceProfileError(route, workspaceDir);
    if (profileError) {
      return failed("auth", profileError);
    }
    // The manual wizard can reach this probe without a config write. Prepare
    // the operator's worker policy outside the candidate's plugin generation.
    const { captureRuntimeConfigAsyncReader, getRuntimeConfigSnapshot } =
      await import("../config/io.js");
    if (!getRuntimeConfigSnapshot()) {
      await runOutsidePluginRuntimeGenerationScope(() =>
        captureRuntimeConfigAsyncReader({ assertCurrent })(),
      );
    }
    assertCurrent();
    let result: AgentRunResultView;
    if (route.runner === "cli") {
      const { runCliAgent: runCli } = await import("../agents/cli-runner.js");
      result = await runCli({
        ...shared,
        executionMode: "side-question",
        cleanupCliLiveSessionOnRunEnd: true,
      });
    } else {
      const { runEmbeddedAgent: runEmbedded } = await import("../agents/embedded-agent.js");
      const harness = route.agentHarnessRuntimeOverride;
      result = await runSetupInferenceProbeWork(runEmbedded, {
        ...shared,
        sessionPersistence: "detached",
        ...(route.authProfileId ? { authProfileIdSource: "user" as const } : {}),
        authProfileStateMode: "read-only",
        allowAuthProfileFallback: false,
        retryConnectionErrors: false,
        retryTransientErrors: false,
        preparedModelRuntimeMode: "isolated-read-only",
        refreshModelCatalog: !harness || harness === "openclaw",
        ...(harness === "codex" ? { cleanupBundleMcpOnRunEnd: true } : {}),
        ...(harness ? { agentHarnessRuntimeOverride: harness } : {}),
        lane: `session:probe-setup-inference:${route.provider}`,
        thinkLevel: "off",
        reasoningLevel: "off",
        verboseLevel: "off",
        disableTrajectory: true,
        modelRun: true,
      });
    }
    throwIfSetupInferenceCancelled({ signal: params.signal });
    const terminalError = extractAgentRunTerminalError(result);
    if (terminalError) {
      throw new Error(terminalError);
    }
    const text = extractAgentRunText(result);
    if (!text) {
      return failed(
        "format",
        "The model started but did not send a reply. Try again or pick another option.",
      );
    }
    const winnerError = await resolveSetupInferenceWinnerError(route, result);
    if (winnerError) {
      return failed("unknown", winnerError);
    }
    if (route.authProfileId && successfulAuth?.authProfileId !== route.authProfileId) {
      return failed(
        "auth",
        `The inference run used profile "${successfulAuth?.authProfileId ?? "unknown"}" instead of the configured profile "${route.authProfileId}".`,
      );
    }
    if (params.requireExecutionOwner && !successfulAuth) {
      return failed(
        "unknown",
        "Inference succeeded, but its runtime did not report an owner that OpenClaw can safely reuse.",
      );
    }
    return {
      ok: true,
      latencyMs: Date.now() - started,
      text,
      auth: successfulAuth ?? (route.authProfileId ? { authProfileId: route.authProfileId } : {}),
      ...(result.meta?.agentMeta?.contextTokens !== undefined
        ? { contextTokens: result.meta.agentMeta.contextTokens }
        : {}),
    };
  } catch (error) {
    if (params.unresolvedModelError && error instanceof UnresolvedModelError) {
      return failed("unavailable", params.unresolvedModelError);
    }
    const described = describeSetupInferenceError(error, route);
    return failed(described.status, described.error);
  } finally {
    preparedRunAdmission.close();
    clearAgentRunContext(runId);
    try {
      await fs.rm(workspaceDir, { recursive: true, force: true });
    } catch (error) {
      params.runtime?.error?.(
        `Could not remove temporary AI setup files: ${await redactSetupInferenceError(error)}`,
      );
      setupInferenceLog.warn("Could not remove the temporary inference test directory.");
    }
  }
}

export type SetupInferencePluginGeneration = {
  config: OpenClawConfig;
  metadataSnapshot: PluginMetadataSnapshot;
  pluginRegistry: PluginRegistry;
};

export async function loadSetupInferencePluginGeneration(params: {
  cache: PluginCache;
  config: OpenClawConfig;
  workspaceDir: string;
  selection: AgentHarnessPluginSelection;
  pendingPluginInstalls?: Record<string, PluginInstallRecord>;
}): Promise<SetupInferencePluginGeneration> {
  const preferBuiltPluginArtifacts = getPluginRuntimeLoadContext(
    getPluginRegistryForContext() ?? undefined,
  )?.preferBuiltPluginArtifacts;
  return withPluginCache(params.cache, async () => {
    const index = params.pendingPluginInstalls
      ? loadInstalledPluginIndex({
          config: params.config,
          workspaceDir: params.workspaceDir,
          env: process.env,
          installRecords: {
            ...(await loadInstalledPluginIndexInstallRecords()),
            ...params.pendingPluginInstalls,
          },
        })
      : undefined;
    const generation = {
      config: params.config,
      metadataSnapshot: await resolvePluginMetadataSnapshotAsync({
        config: params.config,
        env: process.env,
        workspaceDir: params.workspaceDir,
        allowCurrent: false,
        ...(index ? { index } : {}),
      }),
    };
    const pluginRegistry = withPluginRuntimeGenerationScope(generation, () =>
      loadAgentRuntimePluginRegistryHandle({
        config: params.config,
        workspaceDir: params.workspaceDir,
        metadataSnapshot: generation.metadataSnapshot,
        preferBuiltPluginArtifacts,
        selections: [params.selection],
        // This generation is private and discarded after the check. Loading only the
        // selected route's owners avoids recapturing unrelated Gateway plugins.
        basePluginIds: [],
        getConfiguredHarnessRuntimes: () => [],
      }),
    );
    if (!pluginRegistry) {
      throw new Error(`Could not load the ${params.selection.runtime} runtime plugin.`);
    }
    return { ...generation, pluginRegistry };
  });
}

async function revalidateSetupInferenceOwner(params: {
  route: SystemAgentConfiguredRoute;
  auth: AgentExecutionAuthBinding;
  ownerPluginIds?: readonly string[];
}): Promise<SystemAgentVerifiedInferenceBinding> {
  const configuredHarnessId =
    params.route.runner === "embedded"
      ? params.route.agentHarnessRuntimeOverride?.trim()
      : undefined;
  const successfulHarnessId =
    params.auth.agentHarnessId?.trim() ||
    (configuredHarnessId && configuredHarnessId !== "auto" ? configuredHarnessId : undefined);
  const createBinding = () =>
    createSystemAgentVerifiedInferenceBinding({
      configuredRoute: params.route,
      executionRoute: params.route,
      auth: params.auth,
    });
  if (
    params.ownerPluginIds?.length ||
    (params.route.runner === "embedded" &&
      successfulHarnessId &&
      successfulHarnessId !== "openclaw")
  ) {
    const workspaceDir = resolveAgentWorkspaceDir(
      params.route.runConfig,
      params.route.agentId,
      process.env,
    );
    await using cache = createPluginCache();
    const generation = await loadSetupInferencePluginGeneration({
      cache,
      config: params.route.runConfig,
      workspaceDir,
      selection: {
        provider: parseInferenceRef(params.route.modelLabel).provider,
        modelId: params.route.model,
        ...(params.route.runner === "cli"
          ? { runtime: params.route.provider }
          : successfulHarnessId
            ? { runtime: successfulHarnessId }
            : {}),
        agentId: params.route.agentId,
      },
    });
    return await withPluginRuntimeGenerationScope(generation, createBinding);
  }
  return await createBinding();
}

function hasSameOwnerPluginArtifacts(
  binding: SystemAgentVerifiedInferenceBinding,
  snapshot: SystemAgentOwnerPluginArtifactSnapshot,
): boolean {
  return (
    isDeepStrictEqual(binding.ownerPluginIds, snapshot.ownerPluginIds) &&
    isDeepStrictEqual(binding.ownerPluginArtifacts, snapshot.ownerPluginArtifacts)
  );
}

export async function revalidateStableSetupInferenceOwner(params: {
  route: SystemAgentConfiguredRoute;
  auth: AgentExecutionAuthBinding;
  stagedOwnerPluginArtifacts: SystemAgentOwnerPluginArtifactSnapshot | undefined;
}): Promise<SystemAgentVerifiedInferenceBinding> {
  let binding: SystemAgentVerifiedInferenceBinding;
  try {
    binding = await revalidateSetupInferenceOwner({
      route: params.route,
      auth: params.auth,
      ownerPluginIds: params.stagedOwnerPluginArtifacts?.ownerPluginIds,
    });
  } catch (error) {
    throw new SetupInferenceOwnerDriftError(
      `The verified inference owner changed before activation completed. Retry the inference check. (${formatErrorMessage(error)})`,
      { cause: error },
    );
  }
  if (
    !params.stagedOwnerPluginArtifacts ||
    !hasSameOwnerPluginArtifacts(binding, params.stagedOwnerPluginArtifacts)
  ) {
    throw new SetupInferenceOwnerDriftError(
      "The verified inference owner changed before activation completed. Retry the inference check. (The owner plugin runtime changed during its live test.)",
    );
  }
  return binding;
}

export type SetupInferenceRequestParams = {
  agentId?: string;
  modelTarget?: "primary" | "utility";
  runtime: RuntimeEnv;
  timeoutMs?: number;
};

type VerifySetupInferenceParams = SetupInferenceRequestParams & { kind?: "existing-model" };

export function verifySetupInference(
  params: VerifySetupInferenceParams & { bindSession: true },
): Promise<BoundVerifySetupInferenceResult>;

export function verifySetupInference(
  params: VerifySetupInferenceParams & { bindSession?: false },
): Promise<VerifySetupInferenceResult>;

export async function verifySetupInference(
  params: VerifySetupInferenceParams & { bindSession?: boolean },
): Promise<VerifySetupInferenceResult | BoundVerifySetupInferenceResult> {
  const readSnapshot = (await import("../config/config.js")).readConfigFileSnapshot;
  const snapshot = await readSnapshot();
  if (!snapshot.exists) {
    return {
      ok: false,
      status: "unavailable",
      error: `No OpenClaw config exists. Run \`${formatRecoveryCommand("openclaw onboard")}\` first.`,
    };
  }
  if (!snapshot.valid) {
    return { ok: false, status: "format", error: invalidSetupConfigError(snapshot) };
  }
  const cfg: OpenClawConfig = snapshot.runtimeConfig ?? snapshot.config;
  const routeOptions = { modelTarget: params.modelTarget };
  const baselineRoute = await projectInferenceRoute(cfg, params.agentId, routeOptions);
  let verifiedBinding: SystemAgentVerifiedInferenceBinding | undefined;
  const verification = await verifySetupInferenceConfig({
    config: cfg,
    configSnapshot: snapshot,
    readCurrentConfigSnapshot: async () => {
      const current = await readSnapshot();
      if (!current.exists || !current.valid) {
        throw new Error("The current inference config is unavailable. Retry the inference check.");
      }
      return current;
    },
    runtime: params.runtime,
    requireExecutionOwner: params.bindSession === true,
    ...(params.modelTarget ? { modelTarget: params.modelTarget } : {}),
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
    onVerifiedExecution: params.bindSession
      ? (binding) => {
          verifiedBinding = binding;
        }
      : undefined,
  });
  if (!verification.ok) {
    return verification;
  }
  const latestSnapshot = await readSnapshot().catch(() => null);
  const latestConfig =
    latestSnapshot?.exists && latestSnapshot.valid
      ? (latestSnapshot.runtimeConfig ?? latestSnapshot.config)
      : undefined;
  const latestRoute = latestConfig
    ? await projectInferenceRoute(latestConfig, params.agentId, routeOptions)
    : undefined;
  if (!latestRoute || !isDeepStrictEqual(baselineRoute, latestRoute)) {
    return {
      ok: false,
      status: "unknown",
      error:
        "The inference route changed during its live test. Review current model/auth/runtime settings and retry.",
    };
  }
  if (!params.bindSession) {
    return verification;
  }
  if (!verifiedBinding) {
    return {
      ok: false,
      status: "unknown",
      error:
        "The successful inference run did not report an exact execution binding. Retry setup before starting OpenClaw.",
    };
  }
  return { ...verification, binding: verifiedBinding };
}

function executionRouteIdentity(route: SystemAgentConfiguredRoute): unknown {
  const { runConfig: _runConfig, sourceConfig: _sourceConfig, ...identity } = route;
  return identity;
}

export async function resolvePersistentApplyInference(params: {
  binding: SystemAgentVerifiedInferenceBinding;
  runtime: RuntimeEnv;
}): Promise<SystemAgentConfiguredRoute | null> {
  const initialRoute = await resolveSystemAgentVerifiedInferenceRoute(params.binding);
  if (!initialRoute) {
    return null;
  }
  if (!(await hasCurrentSystemAgentOwnerPluginArtifacts(params.binding))) {
    return null;
  }
  if (params.binding.auth.proofKind !== "runtime-owner") {
    return initialRoute;
  }

  const live = await verifySetupInference({
    runtime: params.runtime,
    bindSession: true,
    agentId: params.binding.execution.agentId,
  });
  if (
    !live.ok ||
    !isDeepStrictEqual(live.binding.configuredRoute, params.binding.configuredRoute) ||
    !isDeepStrictEqual(
      executionRouteIdentity(live.binding.execution),
      executionRouteIdentity(params.binding.execution),
    ) ||
    !isDeepStrictEqual(live.binding.executionFingerprint, params.binding.executionFingerprint) ||
    !hasSameOwnerPluginArtifacts(live.binding, params.binding) ||
    !isDeepStrictEqual(live.binding.auth, params.binding.auth)
  ) {
    return null;
  }
  const finalRoute = await resolveSystemAgentVerifiedInferenceRoute(params.binding);
  if (!finalRoute || !(await hasCurrentSystemAgentOwnerPluginArtifacts(params.binding))) {
    return null;
  }
  return finalRoute;
}

export async function verifySetupInferenceConfig(
  params: SetupInferenceRequestParams & {
    config: OpenClawConfig;
    configSnapshot?: SystemAgentConfigSnapshot;
    readCurrentConfigSnapshot?: () => Promise<SystemAgentConfigSnapshot>;
    agentDir?: string;
    onVerifiedExecution?: (binding: SystemAgentVerifiedInferenceBinding) => void;
    requireExecutionOwner?: boolean;
    assertSourceCurrent?: () => void;
    signal?: AbortSignal;
    candidateSetup?: true;
  },
): Promise<VerifySetupInferenceResult> {
  const configuredRoute = await resolveSystemAgentConfiguredRouteFromConfig(
    params.config,
    params.agentId,
    {
      modelTarget: params.modelTarget,
    },
    params.configSnapshot,
  );
  if (!configuredRoute) {
    return {
      ok: false,
      status: "unavailable",
      error:
        params.modelTarget === "primary"
          ? "No primary model is configured for this agent. Choose one in Model Setup, then retry."
          : `No agent model is configured. Run \`${formatRecoveryCommand("openclaw onboard")}\` first.`,
    };
  }
  const route = params.agentDir
    ? { ...configuredRoute, agentDir: params.agentDir }
    : configuredRoute;
  const requireExecutionOwner =
    params.requireExecutionOwner === true || params.onVerifiedExecution !== undefined;
  const baselineRoute = requireExecutionOwner
    ? await projectInferenceRoute(params.config, route.agentId, { modelTarget: params.modelTarget })
    : undefined;
  await using cache = requireExecutionOwner ? createPluginCache() : null;
  let generation: SetupInferencePluginGeneration | undefined;
  const withGeneration = <T>(run: () => T): T =>
    generation ? withPluginRuntimeGenerationScope(generation, run) : run();
  let probeRoute = route;
  let stagedOwnerPluginArtifacts: SystemAgentOwnerPluginArtifactSnapshot | undefined;
  if (cache) {
    try {
      const selection = { provider: route.provider, modelId: route.model, agentId: route.agentId };
      if (
        route.runner === "embedded" &&
        !route.agentHarnessRuntimeOverride &&
        requiresAgentHarnessPluginSelection(selection, route.runConfig)
      ) {
        const workspaceDir = resolveAgentWorkspaceDir(route.runConfig, route.agentId, process.env);
        generation = await loadSetupInferencePluginGeneration({
          cache,
          config: route.runConfig,
          workspaceDir,
          selection,
        });
        if (
          withGeneration(() => resolveSelectedAgentHarnessRuntime(selection, route.runConfig)) ===
            "codex" &&
          resolveAgentHarnessOwnerPluginIds({
            runtime: "codex",
            provider: route.provider,
            config: route.sourceConfig,
            workspaceDir,
            metadataSnapshot: generation.metadataSnapshot,
          }).length === 0
        ) {
          probeRoute = { ...route, agentHarnessRuntimeOverride: "openclaw" };
        }
      }
      stagedOwnerPluginArtifacts = withGeneration(() =>
        captureSystemAgentOwnerPluginArtifacts({
          config: route.sourceConfig,
          executionRoute: probeRoute,
        }),
      );
    } catch (error) {
      return {
        ok: false,
        status: "unavailable",
        error: `Could not bind the configured inference plugin runtime. Refresh or reinstall the plugin and retry. (${await redactSetupInferenceError(error)})`,
      };
    }
  }
  const turn = await withGeneration(() =>
    runSetupInferenceTurn({
      route: probeRoute,
      timeoutMs: params.timeoutMs,
      requireExecutionOwner,
      runtime: params.runtime,
      assertSourceCurrent: params.assertSourceCurrent,
      signal: params.signal,
    }),
  );
  if (!turn.ok) {
    return { ...turn, error: await redactSetupInferenceError(turn.error) };
  }
  if (requireExecutionOwner) {
    try {
      const currentSnapshot = params.readCurrentConfigSnapshot
        ? await params.readCurrentConfigSnapshot()
        : params.configSnapshot;
      const currentConfig =
        params.readCurrentConfigSnapshot && currentSnapshot
          ? (currentSnapshot.runtimeConfig ?? currentSnapshot.config)
          : params.config;
      const currentRoute = await resolveSystemAgentConfiguredRouteFromConfig(
        currentConfig,
        route.agentId,
        {
          modelTarget: params.modelTarget,
        },
        currentSnapshot,
      );
      if (
        !currentRoute ||
        !isDeepStrictEqual(
          baselineRoute!,
          await projectInferenceRoute(currentConfig, route.agentId, {
            modelTarget: params.modelTarget,
          }),
        )
      ) {
        throw new Error(
          "The inference route changed during its live test. Retry the inference check.",
        );
      }
      const binding = await revalidateStableSetupInferenceOwner({
        route: params.agentDir ? { ...currentRoute, agentDir: params.agentDir } : currentRoute,
        auth: turn.auth,
        stagedOwnerPluginArtifacts,
      });
      params.onVerifiedExecution?.(binding);
    } catch (error) {
      return { ok: false, status: "auth", error: await redactSetupInferenceError(error) };
    }
  }
  const warning = params.candidateSetup
    ? resolveSetupContextShortfall(route, turn.contextTokens)
    : undefined;
  return {
    ok: true,
    modelRef: route.modelLabel,
    latencyMs: turn.latencyMs,
    ...(route.modelTarget ? { modelTarget: route.modelTarget } : {}),
    ...(warning ? { warning } : {}),
  };
}
