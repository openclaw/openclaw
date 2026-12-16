import { createAgentHarnessAttemptCancellation } from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  isActiveHarnessContextEngine,
  resolveSandboxContext,
  resolveUserPath,
  type FastModeAutoProgressState,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  retainNativeSessionGenerationAuthority,
  type RetainedNativeSessionGenerationAuthority,
} from "openclaw/plugin-sdk/agent-harness-session-runtime";
import { resolveAgentDir } from "openclaw/plugin-sdk/agent-runtime";
import { resolveSessionAgentIdsStrict } from "openclaw/plugin-sdk/agent-scope-runtime";
import { prepareAgentWorkspaceAttachments } from "openclaw/plugin-sdk/agent-workspace-runtime";
import {
  createDiagnosticTraceContextFromActiveScope,
  freezeDiagnosticTraceContext,
  resolveDiagnosticModelContentCapturePolicy,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { loadExecApprovalsReadOnlyAsync } from "openclaw/plugin-sdk/exec-approvals-runtime";
import { createStageTimingTracker } from "openclaw/plugin-sdk/time-runtime";
import { resolveCodexAppServerForModelProvider } from "./app-server-policy.js";
import { resolveCodexAppServerPreparedAuthHandoff } from "./auth-bridge.js";
import { resolveCodexAppServerAuthProfileIdForAgent } from "./auth-profile.js";
import type { CodexAppServerAuthRequirement } from "./auth-types.js";
import {
  assertCodexSessionRuntimeOwnership,
  resolveCodexBindingAppServerConnection,
} from "./binding-connection.js";
import {
  canUseCodexModelBackedApprovalsReviewerForModel,
  isCodexPairedNodeRemoteExecPlacementSandbox,
  isCodexRemoteExecPlacementSandbox,
  readCodexPluginConfig,
  readCodexRequirementsToml,
  resolveCodexAppServerHomeScope,
  resolveCodexComputerUseConfig,
  resolveCodexModelBackedReviewerPolicyContext,
  resolveOpenClawExecPolicyForCodexAppServer,
  type CodexAppServerRuntimeOptions,
  type CodexPluginConfig,
} from "./config.js";
import { isCodexAppServerProxyLaunch } from "./launch-args.js";
import { resolveCodexNativeHookRelayEvents } from "./native-hook-relay.js";
import { createCodexWorkerClientFactory } from "./node-app-server-transport.js";
import { isCodexAppServerProfilerEnabled } from "./profiler-flag.js";
import { isCodexResponsesOAuthRun } from "./responses-oauth.js";
import { ensureCodexWorkspaceDirOnce } from "./run-attempt-lifecycle.js";
import type { CodexRunAttemptInput } from "./run-attempt-types.js";
import { scopeCodexRunBindingStore } from "./session-binding-scope.js";
import {
  createCodexSessionGenerationSupersededError,
  resolveCodexSessionBinding,
  sessionBindingIdentity,
  type CodexAppServerBindingIdentity,
  type CodexAppServerThreadBinding,
} from "./session-binding.js";
import {
  applyCodexSessionPermissionPolicy,
  resolveCodexEffectiveSessionPermissionPolicy,
  resolveCodexSessionPermissionCwd,
} from "./session-permission-policy.js";
import {
  createIsolatedCodexAppServerClient,
  getLeasedSharedCodexAppServerClient,
} from "./shared-client.js";
import { rotateOversizedCodexAppServerStartupBinding } from "./startup-binding.js";

function withRemoteExecAgentHomeScope(
  pluginConfig: CodexPluginConfig,
  remoteExec: boolean,
): CodexPluginConfig {
  if (!remoteExec || pluginConfig.appServer?.homeScope !== "user") {
    return pluginConfig;
  }
  return { ...pluginConfig, appServer: { ...pluginConfig.appServer, homeScope: "agent" } };
}

export async function prepareCodexAttemptConnection({ params, options }: CodexRunAttemptInput) {
  const attemptStartedAt = Date.now();
  const attemptStartedAtMonotonicMs = performance.now();
  const profilerEnabled = isCodexAppServerProfilerEnabled(params.config);
  const codexModelCallTrace = freezeDiagnosticTraceContext(
    createDiagnosticTraceContextFromActiveScope(),
  );
  const codexModelContentCapture = resolveDiagnosticModelContentCapturePolicy(params.config);
  const codexModelCallId = `${params.runId}:codex-model:1`;
  const fastModeAutoProgressState: FastModeAutoProgressState = params.fastModeAutoProgressState ?? {
    offAnnounced: false,
    resetAnnounced: false,
  };
  const preDynamicStartupStages = createStageTimingTracker();
  const runtimeArtifactRequest =
    params.captureRuntimeArtifact || params.expectedRuntimeArtifact
      ? params.expectedRuntimeArtifact
        ? { expected: params.expectedRuntimeArtifact }
        : {}
      : undefined;
  const configuredPluginConfig = readCodexPluginConfig(options.pluginConfig);
  const requirementsToml = readCodexRequirementsToml({});
  const { sessionAgentId } = resolveSessionAgentIdsStrict({
    sessionKey: params.sessionKey,
    config: params.config,
    agentId: params.agentId,
  });
  // Retained policy owns native and dynamic restrictions; execution identity still owns
  // credentials, hooks, and bindings.
  const policyAgentId = params.sandboxAgentId ?? sessionAgentId;
  preDynamicStartupStages.mark("config");
  const resolvedWorkspace = resolveUserPath(params.workspaceDir);
  await ensureCodexWorkspaceDirOnce(resolvedWorkspace);
  preDynamicStartupStages.mark("workspace");
  const sandboxSessionKey =
    params.sandboxSessionKey?.trim() || params.sessionKey?.trim() || params.sessionId;
  const contextSessionKey = params.sessionKey?.trim() || sandboxSessionKey;
  const sandbox =
    params.sandbox !== undefined
      ? params.sandbox
      : await resolveSandboxContext({
          config: params.config,
          agentId: params.sandboxAgentId,
          sessionKey: sandboxSessionKey,
          workspaceDir: resolvedWorkspace,
        });
  const ownedSandbox = params.sandbox === undefined ? sandbox : undefined;
  let sandboxTransferred = false;
  using _ = {
    [Symbol.dispose]: () => {
      if (!sandboxTransferred) {
        ownedSandbox?.[Symbol.dispose]?.();
      }
    },
  };
  const remoteExec = isCodexRemoteExecPlacementSandbox(sandbox);
  // Remote-exec placement refuses native-home credentials. Keep an operator's
  // local user home scope for local turns, but give the placement an isolated
  // agent home whose prepared OpenAI profile the handoff can forward.
  const pluginConfig = withRemoteExecAgentHomeScope(configuredPluginConfig, remoteExec);
  const computerUseConfig = resolveCodexComputerUseConfig({ pluginConfig });
  // Each worker duplex owns a disposable native client, never a shared local process.
  // Strict one-shot runs also need an attempt-owned process: a shared peer can legitimately
  // keep the cached client alive after this run, which leaves its cleanup receipt unprovable.
  const workerHostedCloud =
    pluginConfig.appServer?.workerHostedCloud === true &&
    isCodexRemoteExecPlacementSandbox(sandbox);
  const attemptClientFactory =
    options.clientFactory ??
    (workerHostedCloud && sandbox
      ? createCodexWorkerClientFactory({
          runtime: options.runtime,
          permissionMode: params.permissionMode,
          sandbox,
          signal: params.abortSignal ?? new AbortController().signal,
          assertCurrent: () => assertCurrent(),
          workspaceReadiness: params.hostCapabilities.workspaceReadiness,
        })
      : isCodexPairedNodeRemoteExecPlacementSandbox(sandbox) ||
          (params.oneShotCliRun === true && params.cleanupBundleMcpOnRunEnd === true)
        ? createIsolatedCodexAppServerClient
        : getLeasedSharedCodexAppServerClient);
  preDynamicStartupStages.mark("sandbox");
  const execPolicy = resolveOpenClawExecPolicyForCodexAppServer({
    // Explicit modes replace legacy fields; full also replaces approval-file floors.
    permissionMode: params.permissionMode,
    execOverrides: params.execOverrides,
    approvals:
      params.permissionMode === "full" ? undefined : await loadExecApprovalsReadOnlyAsync(),
    config: params.config,
    agentId: policyAgentId,
  });
  const agentDir = params.agentDir ?? resolveAgentDir(params.config ?? {}, sessionAgentId);
  const preparedEnvironment = params.hostCapabilities.preparedEnvironment?.();
  const assertLocalTargetSupported = (unsupported: boolean) => {
    if (preparedEnvironment?.localProcessEnv && unsupported) {
      throw new Error(
        "This runtime cannot target the diagnosed local installation. Use an owned local Codex stdio process, or use the saved prompt with a suggested external or manual handoff on this machine.",
      );
    }
  };
  assertLocalTargetSupported(sandbox?.enabled === true || remoteExec);
  const preparedShellEnvironment = preparedEnvironment
    ? {
        ...preparedEnvironment.credentialScrubEnv,
        ...(sandbox?.enabled || remoteExec || preparedEnvironment.hostExecutionRequired
          ? undefined
          : preparedEnvironment.localIdentityEnv),
        ...preparedEnvironment.localProcessEnv,
      }
    : undefined;
  const baseShellEnvironment =
    preparedShellEnvironment && Object.keys(preparedShellEnvironment).length > 0
      ? preparedShellEnvironment
      : undefined;
  // An empty system-detected overlay intentionally keeps the runtime user's native shell identity.
  // Selected, scrubbed, or remote identities must not let a later profile replace that decision.
  const disableLoginShell =
    remoteExec ||
    preparedEnvironment?.localProcessEnv !== undefined ||
    preparedEnvironment?.managedLocalIdentity === true ||
    (preparedEnvironment !== undefined &&
      Object.keys(preparedEnvironment.credentialScrubEnv).length > 0);
  const ownsLocalExecution = (appServer: CodexAppServerRuntimeOptions) =>
    !sandbox?.enabled &&
    !remoteExec &&
    appServer.start.transport === "stdio" &&
    !isCodexAppServerProxyLaunch(appServer.start.args) &&
    !appServer.remoteWorkspaceRoot;
  let scratchEnv: Record<string, string> | undefined;
  let shellEnvironment = baseShellEnvironment;
  let shellPathPrepend: readonly string[] | undefined;
  let shellGitConfigParameters: string | undefined;
  const withPreparedProcessEnv = <T extends CodexAppServerRuntimeOptions>(appServer: T) => {
    // Peer locality is not process ownership: disconnected socket turns can outlive recovery.
    assertLocalTargetSupported(
      appServer.start.transport !== "stdio" || Boolean(appServer.remoteWorkspaceRoot),
    );
    // Resolve placement before projecting host PATH; socket peers and remote workspaces
    // own their tool lookup even when their control connection runs on this machine.
    const ownedLocalProcess = ownsLocalExecution(appServer);
    const localToolEnv = ownedLocalProcess ? preparedEnvironment?.localToolEnv : undefined;
    shellGitConfigParameters = ownedLocalProcess
      ? preparedEnvironment?.localGitConfigParameters
      : undefined;
    const hasLocalToolEnv = localToolEnv && Object.keys(localToolEnv).length > 0;
    shellPathPrepend = hasLocalToolEnv ? preparedEnvironment?.localToolPathPrepend : undefined;
    const processEnvironment = hasLocalToolEnv
      ? { ...baseShellEnvironment, ...localToolEnv }
      : baseShellEnvironment;
    shellEnvironment = ownedLocalProcess
      ? { ...processEnvironment, ...scratchEnv }
      : processEnvironment;
    // Tool lookup must not reject native login requests. Codex owns profile and
    // snapshot startup; only the identity restrictions above disable login.
    return processEnvironment
      ? {
          ...appServer,
          start: { ...appServer.start, env: { ...appServer.start.env, ...processEnvironment } },
        }
      : appServer;
  };
  let bindingIdentity: CodexAppServerBindingIdentity = sessionBindingIdentity({
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    config: params.config,
  });
  let bindingStore = options.bindingStore;
  preDynamicStartupStages.mark("session-agent");
  let activeContextEngine = isActiveHarnessContextEngine(params.contextEngine)
    ? params.contextEngine
    : undefined;
  const isInactiveThreadBootstrapBinding = (binding: CodexAppServerThreadBinding | undefined) =>
    !activeContextEngine && binding?.contextEngine?.projection?.mode === "thread_bootstrap";
  let generationAuthority: RetainedNativeSessionGenerationAuthority | undefined;
  let generationAuthorityTransferred = false;
  using captures = new DisposableStack();
  captures.defer(() => {
    if (!generationAuthorityTransferred) {
      generationAuthority?.release();
    }
  });
  // Only a durable session row authorizes stable-key ownership. Caller-owned
  // transcripts omit a store target, so classify them against the default store too.
  if (bindingIdentity.kind === "session" && bindingIdentity.sessionKey) {
    generationAuthority = await retainNativeSessionGenerationAuthority({
      config: params.config,
      storePath: params.sessionTarget?.storePath,
      target: bindingIdentity,
      createSupersededError: createCodexSessionGenerationSupersededError,
    });
    if (generationAuthority.state === "superseded") {
      throw createCodexSessionGenerationSupersededError(bindingIdentity.sessionId);
    }
    if (generationAuthority.state === "ephemeral") {
      generationAuthority.release();
      generationAuthority = undefined;
      // Stable-key fences protect only durable session rows. Ephemeral callers rotate
      // physical ids, so sharing that owner would strand every run after the first.
      const logicalIdentity = bindingIdentity;
      const physicalIdentity = {
        kind: "session",
        agentId: bindingIdentity.agentId,
        sessionId: bindingIdentity.sessionId,
      } as const;
      bindingStore = scopeCodexRunBindingStore({
        bindingStore,
        logicalIdentity,
        physicalIdentity,
      });
      bindingIdentity = physicalIdentity;
    }
  }
  let modelExecution: ReturnType<NonNullable<typeof params.hostCapabilities.bindModelExecution>>;
  const assertModelExecutionCurrent = () => modelExecution?.assertCurrent();
  generationAuthorityTransferred = true;
  const {
    binding: admittedBinding,
    authority: bindingAuthority,
    release: releaseBindingAuthority,
  } = await resolveCodexSessionBinding({
    reclaimStale: true,
    generationAuthority,
    bindingStore,
    identity: bindingIdentity,
    config: params.config,
    storePath: params.sessionTarget?.storePath,
    assertCurrent: params.hostCapabilities.assertActive,
    signal: params.abortSignal,
    assertBinding: params.expectedSessionRuntimeOwnership
      ? (binding) =>
          assertCodexSessionRuntimeOwnership(binding, params.expectedSessionRuntimeOwnership)
      : undefined,
  });
  let bindingAuthorityTransferred = false;
  captures.defer(() => {
    if (!bindingAuthorityTransferred) {
      releaseBindingAuthority();
    }
  });
  const assertCurrent = () => {
    bindingAuthority.assertCurrent();
    assertModelExecutionCurrent();
  };
  const authority = bindingAuthority.withLiveness(assertCurrent);
  let startupBinding = admittedBinding;
  preDynamicStartupStages.mark("read-binding");
  const usesSupervisionConnection = startupBinding?.connectionScope === "supervision";
  const selectedAuthProfileId =
    params.runtimePlan?.auth.forwardedAuthProfileId ??
    params.authProfileId ??
    startupBinding?.authProfileId;
  // A resolved key can describe Gateway model availability, not worker auth intent.
  // Worker-owned handoff below never forwards it; explicit account choices still reject.
  if (workerHostedCloud && (usesSupervisionConnection || selectedAuthProfileId)) {
    throw new Error("Use worker auth: detach supervision and clear the Gateway auth profile.");
  }
  if (usesSupervisionConnection && isCodexResponsesOAuthRun(params)) {
    throw new Error(
      "ChatGPT subscription sharing requires an OpenClaw-owned Codex session; detach from native supervision first.",
    );
  }
  if (usesSupervisionConnection) {
    activeContextEngine = undefined;
  }
  if (usesSupervisionConnection && pluginConfig.supervision?.enabled !== true) {
    throw new Error(
      "Codex supervision is disabled; refusing to open a native user-home supervised session",
    );
  }
  const resolveRuntimeOptionsForBinding = async (
    binding: CodexAppServerThreadBinding | undefined,
    selection: { modelProvider?: string; model?: string },
  ) =>
    (
      await resolveCodexBindingAppServerConnection({
        binding,
        pluginConfig,
        execPolicy,
        modelProvider: selection.modelProvider,
        model: selection.model,
        config: params.config,
        agentDir,
        requirementsToml,
        openClawSandboxActive: sandbox?.enabled === true,
        sessionPermissionMode: params.permissionMode,
        assertCurrent,
      })
    ).appServer;
  const initialStartupBindingHadInactiveThreadBootstrap =
    isInactiveThreadBootstrapBinding(startupBinding);
  const appServerHomeScope = resolveCodexAppServerHomeScope({ appServer: pluginConfig.appServer });
  const nativeCommandAuth = params.runtimePlan?.auth.selectedAuthMode === "native-command";
  if (nativeCommandAuth && usesSupervisionConnection) {
    throw new Error("Native command auth requires an OpenClaw-owned Codex session.");
  }
  const preparedAuthRoute = usesSupervisionConnection
    ? undefined
    : params.runtimePlan?.auth.modelRoute;
  const startupAuthRequirement: CodexAppServerAuthRequirement | undefined = nativeCommandAuth
    ? "native-command"
    : preparedAuthRoute?.authRequirement;
  const nativeAuthOwned = usesSupervisionConnection || workerHostedCloud || nativeCommandAuth;
  const resolvedStartupAuthProfileId = nativeCommandAuth
    ? params.authProfileId || params.runtimePlan?.auth.forwardedAuthProfileId
    : nativeAuthOwned
      ? undefined
      : preparedAuthRoute
        ? params.runtimePlan?.auth.forwardedAuthProfileId
        : await resolveCodexAppServerAuthProfileIdForAgent({
            authProfileId: selectedAuthProfileId,
            authProfileStore: params.authProfileStore,
            agentDir,
            config: params.config,
          });
  // Worker hosting keeps all authentication on the worker. Other native-command
  // placements still use the handoff owner, including its remote-exec refusal.
  const authHandoff =
    usesSupervisionConnection || workerHostedCloud
      ? { authProfileId: undefined, nativeAuthProfile: true, preparedAuth: undefined }
      : await resolveCodexAppServerPreparedAuthHandoff({
          authRequirement: startupAuthRequirement,
          resolvedApiKey: params.resolvedApiKey,
          authProfileId: resolvedStartupAuthProfileId,
          authProfileStore: params.authProfileStore,
          agentDir,
          homeScope: appServerHomeScope,
          requirePreparedAuth: isCodexRemoteExecPlacementSandbox(sandbox),
          config: params.config,
          subscriptionProfileRequiredError:
            "Prepared Codex subscription route requires a forwarded OpenAI OAuth or token profile.",
          subscriptionProfileUnusableError: "Prepared Codex subscription auth profile is unusable.",
        });
  const {
    authProfileId: startupAuthProfileId,
    nativeAuthProfile,
    preparedAuth: startupPreparedAuth,
  } = authHandoff;
  const startupClientAuthProfileId =
    nativeAuthOwned || appServerHomeScope === "user" || startupPreparedAuth?.kind === "api-key"
      ? null
      : startupAuthProfileId;
  const resolveReviewerPolicyContext = (binding: CodexAppServerThreadBinding | undefined) => {
    const nativeModelOwned = binding?.preserveNativeModel === true;
    return resolveCodexModelBackedReviewerPolicyContext({
      provider: nativeModelOwned ? "codex" : params.provider,
      model: nativeModelOwned ? binding.model : params.modelId,
      bindingModelProvider: binding?.modelProvider,
      bindingModel: binding?.model,
      nativeAuthProfile,
    });
  };
  let reviewerPolicyContext = resolveReviewerPolicyContext(startupBinding);
  preDynamicStartupStages.mark("auth-profile");
  let configuredAppServer = await resolveRuntimeOptionsForBinding(
    startupBinding,
    reviewerPolicyContext,
  );
  const effectiveWorkspace =
    workerHostedCloud && sandbox
      ? sandbox.containerWorkdir
      : sandbox?.enabled
        ? sandbox.workspaceAccess === "rw"
          ? resolvedWorkspace
          : sandbox.workspaceDir
        : resolvedWorkspace;
  const requestedCwd = params.cwd ? resolveUserPath(params.cwd) : undefined;
  if (sandbox?.enabled && requestedCwd && requestedCwd !== resolvedWorkspace) {
    throw new Error(
      "cwd override is not supported for sandboxed Codex app-server runs; omit cwd or use the agent workspace as cwd",
    );
  }
  const sessionPermissionCwd = resolveCodexSessionPermissionCwd({
    permissionMode: params.permissionMode,
    sessionRoot: params.sessionRoot,
    defaultRoot: effectiveWorkspace,
    requestedCwd,
    fallbackCwd: effectiveWorkspace,
  });
  const effectiveCwd = sandbox?.enabled ? effectiveWorkspace : sessionPermissionCwd;
  if (!workerHostedCloud && effectiveWorkspace !== resolvedWorkspace) {
    await ensureCodexWorkspaceDirOnce(effectiveWorkspace);
  }
  preDynamicStartupStages.mark("effective-workspace");
  const resolveFinalAppServer = (
    configured: typeof configuredAppServer,
    selection: { modelProvider?: string; model?: string },
  ) => {
    const session = applyCodexSessionPermissionPolicy({
      appServer: configured,
      permissionMode: params.permissionMode,
      sessionRoot: params.sessionRoot,
      defaultRoot: effectiveWorkspace,
      pluginConfig,
      canUseAutoReview: canUseCodexModelBackedApprovalsReviewerForModel({
        modelProvider: selection.modelProvider,
        model: selection.model,
        config: params.config,
        env: { ...process.env, ...configured.start.env, ...shellEnvironment },
        agentDir,
        homeScope: configured.start.homeScope,
        codexArgs: configured.start.args,
      }),
      requirementsToml,
      policyLocked: startupBinding?.connectionScope === "supervision",
      execMode: execPolicy.mode,
    });
    const trusted = resolveCodexAppServerForModelProvider({
      appServer: session,
      provider: selection.modelProvider,
      model: selection.model,
      config: params.config,
      env: { ...process.env, ...session.start.env, ...shellEnvironment },
      agentDir,
    });
    return withPreparedProcessEnv(
      workerHostedCloud && sandbox
        ? { ...trusted, connectionClass: "remote", remoteWorkspaceRoot: sandbox.containerWorkdir }
        : trusted,
    );
  };
  let appServer = resolveFinalAppServer(configuredAppServer, reviewerPolicyContext);
  preDynamicStartupStages.mark("app-server-policy");
  preDynamicStartupStages.mark("native-hook-relay");
  const terminalState = {
    // SAFETY: Finalization records a settled status only after native completion and local outcome checks.
    settledTurnStatus: undefined as "completed" | "failed" | undefined,
    explicitCancellationObserved: false,
    explicitCancellationReason: undefined as unknown,
    terminalOutcomeFrozen: false,
    sharedAbortAllowedAfterTerminalOutcome: false,
  };
  const cancellation = createAgentHarnessAttemptCancellation({
    upstreamSignal: params.abortSignal,
    onAttemptAbort: () => params.onAttemptAbort?.(),
    state: terminalState,
  });
  const { controller: runAbortController, abortExplicitly } = cancellation;
  let detachModelAbort: (() => void) | undefined;
  const releaseModelExecution = () => {
    detachModelAbort?.();
    detachModelAbort = undefined;
    modelExecution?.release();
  };
  const bindModelExecution = (
    model: Parameters<NonNullable<typeof params.hostCapabilities.bindModelExecution>>[0],
  ) => {
    assertCurrent();
    const bind = params.hostCapabilities.bindModelExecution;
    if (!bind) {
      throw new Error("Codex inference requires host model execution authority.");
    }
    const execution = bind(model);
    releaseModelExecution();
    modelExecution = execution;
    if (!execution) {
      return;
    }
    const abortModelExecution = () => abortExplicitly(execution.signal.reason);
    execution.signal.addEventListener("abort", abortModelExecution, { once: true });
    detachModelAbort = () => execution.signal.removeEventListener("abort", abortModelExecution);
    if (execution.signal.aborted) {
      abortModelExecution();
    }
    execution.assertCurrent();
  };
  try {
    if (workerHostedCloud) {
      // Worker initialization can execute native auth before turn-time model selection,
      // including when Gateway discovery selected an API-key/subscription availability route.
      bindModelExecution({ provider: params.provider, model: params.modelId });
    }
    const startupBindingBeforeRotation = startupBinding;
    const startupBindingResolution = await rotateOversizedCodexAppServerStartupBinding({
      assertCurrent,
      authority,
      binding: startupBinding,
      bindingStore,
      identity: bindingIdentity,
      agentDir,
      codexHome: appServer.start.codexHome ?? appServer.start.env?.CODEX_HOME,
      config: params.config,
      contextEngineActive: Boolean(activeContextEngine),
      expectedSessionRuntimeOwnership: params.expectedSessionRuntimeOwnership,
    });
    startupBinding = startupBindingResolution.binding;
    const initialInactiveThreadBootstrapBindingForcedFreshStart =
      initialStartupBindingHadInactiveThreadBootstrap && !startupBinding?.threadId;
    preDynamicStartupStages.mark("rotate-binding");
    // Rotation returns the original binding on the common resume path; only a
    // cleared or replaced native thread changes its model, policy, or connection.
    if (startupBinding !== startupBindingBeforeRotation) {
      reviewerPolicyContext = resolveReviewerPolicyContext(startupBinding);
      configuredAppServer = await resolveRuntimeOptionsForBinding(
        startupBinding,
        reviewerPolicyContext,
      );
      appServer = resolveFinalAppServer(configuredAppServer, reviewerPolicyContext);
    }
    const sessionPermissionPolicy = resolveCodexEffectiveSessionPermissionPolicy({
      appServer,
      permissionMode: params.permissionMode,
      sessionRoot: params.sessionRoot,
      defaultRoot: effectiveWorkspace,
    });
    if (sessionPermissionPolicy) {
      params.permissionMode = sessionPermissionPolicy.mode;
      params.sessionRoot = sessionPermissionPolicy.root;
      (params.execOverrides ??= {}).mode = sessionPermissionPolicy.execMode;
    }
    // Only local execution roots address Gateway settings; remote paths belong
    // to their executor. Prepare after permission admission and before tools/startup.
    if (ownsLocalExecution(appServer)) {
      scratchEnv = await params.hostCapabilities.prepareLocalExecScratch?.({
        cwd: params.sessionRoot ?? effectiveCwd,
      });
      shellEnvironment = { ...shellEnvironment, ...scratchEnv };
      params.hostCapabilities.prepareContinuationRetryCount?.({ cwd: effectiveCwd });
    }
    const nativeHookRelayEvents = resolveCodexNativeHookRelayEvents({
      configuredEvents: options.nativeHookRelay?.events,
      appServer,
    });
    const mutable = {
      startupBinding,
      startupContextTokens: startupBindingResolution.startupContextTokens,
      pluginAppServer: appServer,
      // Captured before rotation: a rotated-away thread's observed density is the
      // best available sample for sizing the fresh thread's continuity projection.
      continuityCalibration: startupBindingBeforeRotation?.continuityCalibration,
    };
    const resolveRuntimeOptionsForCurrentBinding = async (selection: {
      modelProvider?: string;
      model?: string;
    }) =>
      resolveFinalAppServer(
        await resolveRuntimeOptionsForBinding(mutable.startupBinding, selection),
        selection,
      );
    assertCurrent();
    // Host capabilities are identity-keyed; carry generation proof separately.
    sandboxTransferred = true;
    bindingAuthorityTransferred = true;
    return {
      params,
      prepareInputAttachments: async (
        request: Omit<
          Parameters<NonNullable<typeof params.hostCapabilities.prepareInputAttachments>>[0],
          "placement"
        >,
      ) => {
        const assertPreparationCurrent = () => {
          assertCurrent();
          request.signal?.throwIfAborted();
          request.assertCurrent();
        };
        assertPreparationCurrent();
        if (request.turn) {
          const remoteNote = await prepareAgentWorkspaceAttachments({
            workspaceDir: params.workspaceDir,
            turn: {
              ...request.turn,
              config: params.config,
              timeoutMs: params.timeoutMs,
              abortSignal: request.signal,
            },
            assertCurrent: assertPreparationCurrent,
          });
          assertPreparationCurrent();
          if (remoteNote) {
            return { text: remoteNote, required: true };
          }
        }
        if (
          sandbox?.enabled ||
          params.disableTools ||
          params.toolsAllow?.length === 0 ||
          params.toolExecutionAllow?.length === 0 ||
          remoteExec ||
          appServer.start.transport !== "stdio" ||
          appServer.remoteWorkspaceRoot ||
          (params.permissionMode && params.permissionMode !== "full")
        ) {
          return undefined;
        }
        const note = await params.hostCapabilities.prepareInputAttachments?.({
          ...request,
          placement: "local-host",
          assertCurrent: assertPreparationCurrent,
        });
        assertPreparationCurrent();
        return note ? { text: note, required: false } : undefined;
      },
      assertCurrent,
      authority,
      releaseBindingAuthority,
      withCurrent: authority.withCurrent,
      assertLegacyCurrent: authority.assertLegacyCurrent,
      assertModelExecutionCurrent,
      bindModelExecution,
      releaseModelExecution,
      options,
      attemptStartedAt,
      attemptStartedAtMonotonicMs,
      profilerEnabled,
      codexModelCallTrace,
      codexModelContentCapture,
      codexModelCallId,
      fastModeAutoStartedAtMs: params.fastModeStartedAtMs,
      fastModeAutoProgressState,
      preDynamicStartupStages,
      attemptClientFactory,
      workerHostedCloud,
      callerOwnedAttemptClient:
        workerHostedCloud || attemptClientFactory === createIsolatedCodexAppServerClient,
      runtimeArtifactRequest,
      pluginConfig,
      computerUseConfig,
      sessionAgentId,
      policyAgentId,
      resolvedWorkspace,
      sandboxSessionKey,
      contextSessionKey,
      sandbox,
      releaseSandboxContext: () => ownedSandbox?.[Symbol.dispose]?.(),
      agentDir,
      shellEnvironment,
      shellPathPrepend,
      shellGitConfigParameters,
      disableLoginShell,
      bindingIdentity,
      bindingStore,
      activeContextEngine,
      isInactiveThreadBootstrapBinding,
      usesSupervisionConnection,
      startupAuthProfileId,
      startupAuthRequirement,
      nativeCommandAuth,
      startupPreparedAuth,
      startupClientAuthProfileId,
      effectiveWorkspace,
      effectiveCwd,
      appServer,
      ownsLocalExecution,
      sessionPermissionPolicy,
      nativeHookRelayEvents,
      runAbortController,
      terminalState,
      abortExplicitly,
      cancellation,
      resolveReviewerPolicyContext,
      resolveRuntimeOptionsForCurrentBinding,
      mutable,
      initialStartupBindingHadInactiveThreadBootstrap,
      initialInactiveThreadBootstrapBindingForcedFreshStart,
      // Prompt continuity must see a thread the token fuse rotated away above.
      initialNativeThreadId: startupBindingBeforeRotation?.threadId,
    };
  } catch (error) {
    // The attempt owns this listener only after connection preparation returns.
    cancellation.dispose();
    releaseModelExecution();
    throw error;
  }
}

export type CodexAttemptConnection = Awaited<ReturnType<typeof prepareCodexAttemptConnection>>;
