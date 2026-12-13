import crypto from "node:crypto";
import { parse as parseSemver } from "semver";
import { assertAgentRunLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import { isTruthyEnvValue } from "../../infra/env.js";
import { formatErrorMessage, toErrorObject } from "../../infra/errors.js";
import {
  getInstallationTarget,
  installationTargetEnv,
  LOCAL_INSTALLATION_TARGET_UNSUPPORTED,
} from "../../infra/installation-target-context.js";
import { compareValidSemver } from "../../infra/semver.js";
import type { ImageContent } from "../../llm/types.js";
import { readRuntimePromptImageFactIndexes } from "../../media/runtime-prompt-image-provenance.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import { applySkillEnvOverridesFromSnapshot } from "../../skills/runtime/env-overrides.js";
import { resolveAdmittedRunActiveAssertion } from "../admitted-run-context.js";
import {
  fingerprintCliRuntimeArtifact,
  resolveCliRuntimeOwnerFingerprint,
} from "../cli-auth-epoch.js";
import { resolveCliExecutableIdentity } from "../cli-executable-identity.js";
import { openingCliForks, type LiveCliForkRequester } from "../cli-fork-requester.js";
import { hashCliImageTurnEntryId } from "../cli-image-turn-correlation.js";
import type { CliNativeReplyCallbacks, CliOutput } from "../cli-output-contracts.js";
import {
  detectImageReferences,
  hasHydratableMediaImages,
  buildPromptImageFailureNotice,
} from "../embedded-agent-runner/run/images.js";
import { prepareAgentExecScratch } from "../exec-scratch.js";
import { findCliTimeoutError, recordModelFallbackStop } from "../failover-error.js";
import { resolveFastModeForElapsed } from "../fast-mode.js";
import { applyPluginTextReplacements } from "../plugin-text-transforms.js";
import { prepareCliBundleMcpCaptureAttempt } from "./bundle-mcp.js";
import { runCliCleanup } from "./cleanup.js";
import {
  acceptsCliLiveSession,
  buildCliLiveOwnerKey,
  restartCliLiveSession,
} from "./cli-live-session-registry.js";
import { resolveCliSessionId } from "./cli-run-recovery.js";
import { cliMcpCatalogDigest } from "./completion-mcp-startup.js";
import { createCliEventHandlers } from "./execute-events.js";
import { NODE_CLAUDE_FORWARD_ENV_KEYS, resolveNodeClaudeAuthEnv } from "./execute-logging.js";
import { stripGatewayLocalClaudeArgs } from "./execute-node-claude.js";
import { executeCliProcess } from "./execute-process.js";
import { createCliToolTracking } from "./execute-tool-tracking.js";
import {
  resolveCliExecutionInvocation,
  resolveCliValidationLeadingArgv,
} from "./execution-command.js";
import { resolveCliChildEnv } from "./execution-env.js";
import { readCliStreamRefusalOutput, recordCliStreamRefusalToolEffects } from "./exit-error.js";
import {
  buildCliArgs,
  isClaudeCliBackendId,
  prepareCliPromptImagePayload,
  resolveCliRunQueueKey,
  resolvePromptInput,
  resolveSessionIdToSend,
  resolveSystemPromptUsage,
  selectCliForkImages,
  writeCliSystemPromptFile,
} from "./helpers.js";
import { cliBackendLog, CLI_BACKEND_LOG_OUTPUT_ENV } from "./log.js";
import { createClaudeCliModelCallDiagnostics } from "./model-call-diagnostics.js";
import { readCliPromptContext, toCliModelRequestPayload } from "./model-request-hook.js";
import {
  recallNativeSessionSystemPrompt,
  rememberNativeReplyPrompt,
  rememberNativeSessionSystemPrompt,
} from "./native-session-system-prompt.js";
import { composeCliPromptContext } from "./prompt-context.js";
import { resolveCliNoOutputTimeoutMs, resolveCliRunTimeoutOverrideMs } from "./reliability.js";
import { recordCliModelCompleted, recordCliTrajectoryEvent } from "./trajectory.js";
import type { PreparedCliRunContext } from "./types.js";

function exactToolAvailabilityError(params: {
  code: "unsupported" | "runtime-unavailable";
  isolatedCompletion: boolean;
  message: string;
}): Error {
  if (!params.isolatedCompletion) {
    return new Error(params.message);
  }
  return Object.assign(new Error(params.message), {
    name: "IsolatedCompletionRuntimeError",
    code: params.code,
  });
}

type ExecutePreparedCliRunOptions = CliNativeReplyCallbacks & {
  /** Exact current-turn image snapshot approved by before_agent_run, reused on recovery. */
  promptImages?: ImageContent[];
  promptImageFailedCount?: number;
  forkImages?: ImageContent[];
  freshForkImageContext?: string;
  onPhase?: (phase: "send" | "resolve" | "cleanup") => void;
  /** Receives the exact composed prompt sent to the CLI, once per attempt. */
  onPromptPrepared?: (prompt: string) => void;
};

export async function executePreparedCliRun(
  inputContext: PreparedCliRunContext,
  cliSessionIdToUse?: string,
  options?: ExecutePreparedCliRunOptions,
): Promise<CliOutput> {
  const context = inputContext;
  const params = context.params;
  const backend = context.preparedBackend.backend;
  const executionTarget = context.executionTarget;
  const localProcessEnv = installationTargetEnv(getInstallationTarget());
  if (localProcessEnv && executionTarget.kind === "node") {
    throw new Error(LOCAL_INSTALLATION_TARGET_UNSUPPORTED);
  }
  const nodePlacement = executionTarget.kind === "node" ? executionTarget.placement : null;
  const usePluginOwnedExecution = executionTarget.kind === "plugin";
  const { sessionId: resolvedSessionId, isNew } = resolveSessionIdToSend({
    backend,
    cliSessionId: cliSessionIdToUse,
  });
  const useResume = Boolean(
    cliSessionIdToUse && resolvedSessionId && backend.resumeArgs && backend.resumeArgs.length > 0,
  );
  if (
    params.cliMcpStartup &&
    (!useResume ||
      params.forkCliSessionOnResume ||
      executionTarget.kind !== "process" ||
      cliMcpCatalogDigest(resolvedSessionId, context.systemPromptReport) !==
        params.cliMcpStartup.digest)
  ) {
    throw new Error("Cannot resume the CLI requester in its original native session");
  }
  const resendSystemPromptForSoftResume = context.reusableCliSession.mode === "reuse-with-drift";
  const systemPromptArg = resolveSystemPromptUsage({
    backend,
    isNewSession: isNew || resendSystemPromptForSoftResume,
    systemPrompt:
      (params.controlOperation === "compact" &&
        resolvedSessionId &&
        recallNativeSessionSystemPrompt(context.backendResolved.id, resolvedSessionId)) ||
      context.systemPrompt,
  });
  const shouldSendSystemPrompt =
    systemPromptArg &&
    (!useResume || backend.systemPromptWhen === "always" || resendSystemPromptForSoftResume);
  let systemPromptFile: Awaited<ReturnType<typeof writeCliSystemPromptFile>> | undefined;
  const nodeSystemPrompt = nodePlacement && shouldSendSystemPrompt ? systemPromptArg : undefined;

  const attemptPrompt = cliSessionIdToUse
    ? params.prompt
    : (context.openClawHistoryPrompt ?? params.prompt);
  // Recovery reuses preparation. A timeout fork must not receive a handoff for a plain resume.
  const preparedResume =
    useResume &&
    cliSessionIdToUse === resolveCliSessionId(context.reusableCliSession) &&
    (params.forkCliSessionOnResume
      ? params.cliSessionBinding?.forkNextResume &&
        params.cliSessionResumeAt === params.cliSessionBinding.resumeCheckpointId
      : !params.cliSessionBinding?.forkNextResume);
  const preparedFresh = !cliSessionIdToUse && !resolveCliSessionId(context.reusableCliSession);
  const historyImages = cliSessionIdToUse ? undefined : context.historyImages;
  const handoff = historyImages
    ? "Screenshots refer to the numbered attachments in the recovered history."
    : preparedResume || preparedFresh
      ? context.resumeContext
      : options?.freshForkImageContext;
  const turnContext = [context.contextEngineSystemPromptAddition, handoff]
    .filter(Boolean)
    .join("\n\n");
  const basePrompt = usePluginOwnedExecution
    ? attemptPrompt
    : composeCliPromptContext(attemptPrompt, { prependContext: turnContext });
  const privatePrependContext = [
    usePluginOwnedExecution ? context.contextEngineSystemPromptAddition : undefined,
    context.promptContext?.prependContext,
    usePluginOwnedExecution ? handoff : undefined,
  ]
    .filter(Boolean)
    .join("\n\n");
  let prompt =
    params.controlOperation !== undefined
      ? basePrompt
      : applyPluginTextReplacements(basePrompt, context.backendResolved.textTransforms?.input);
  let promptContext: PreparedCliRunContext["promptContext"] =
    privatePrependContext || context.promptContext?.appendContext
      ? {
          ...(privatePrependContext
            ? {
                prependContext: applyPluginTextReplacements(
                  privatePrependContext,
                  context.backendResolved.textTransforms?.input,
                ),
              }
            : {}),
          ...(context.promptContext?.appendContext
            ? {
                appendContext: applyPluginTextReplacements(
                  context.promptContext.appendContext,
                  context.backendResolved.textTransforms?.input,
                ),
              }
            : {}),
        }
      : undefined;
  // Last text a plugin can screen before the CLI owns it; image paths stay host-owned.
  if (context.beforeModelRequest) {
    const request = await context.beforeModelRequest(
      toCliModelRequestPayload(prompt, promptContext),
    );
    prompt = request.prompt;
    promptContext = readCliPromptContext(request);
  }
  // Task text (including quoted history) cannot stand in for a handoff removed by a hook.
  const sentForkHandoff =
    handoff &&
    (usePluginOwnedExecution ? promptContext?.prependContext : prompt)?.includes(handoff);
  if (
    nodePlacement &&
    ((params.images?.length ?? 0) > 0 ||
      (params.mediaImageLayout
        ? params.mediaImageLayout.slots.length > 0
        : hasHydratableMediaImages(params.media)) ||
      (params.imagePrompt ? detectImageReferences(params.imagePrompt).length > 0 : false))
  ) {
    throw new Error("paired-node Claude CLI sessions do not support attachments or images");
  }
  const imageTurnEntryId = isClaudeCliBackendId(context.backendResolved.id)
    ? params.userTurnTranscriptRecorder?.getAdmissionReceipt()?.entryId
    : undefined;
  // A text-only opener can still receive an image steer before its first checkpoint.
  let sentImages: LiveCliForkRequester["sentImages"] =
    preparedFresh && usePluginOwnedExecution && isClaudeCliBackendId(context.backendResolved.id)
      ? []
      : undefined;
  const forkImages = params.controlOperation === "fork" ? historyImages : options?.forkImages;
  if (sentForkHandoff && forkImages) {
    const current = options?.promptImages ?? [];
    const inherited = selectCliForkImages(prompt, current, forkImages);
    promptContext ??= {};
    let notice: string | undefined;
    if (historyImages) {
      const numbers = readRuntimePromptImageFactIndexes(historyImages)?.flatMap((index, i) =>
        index !== null && inherited.includes(historyImages[i]!) ? [index + 1] : [],
      );
      notice = `Attached screenshots in order: ${numbers?.join(", ") || "none"}. Other numbered screenshots are unavailable.`;
    } else if (inherited.length < (context.forkImages?.length ?? 0)) {
      notice = "[Some requester images exceeded the fork image budget.]";
    }
    if (notice) {
      promptContext.appendContext = [promptContext.appendContext, notice]
        .filter(Boolean)
        .join("\n\n");
    }
    if (inherited.length) {
      promptContext.forkInputImages = [...inherited, ...current];
      sentImages = inherited.flatMap((image) => context.forkImageSources?.get(image) ?? []);
    }
  }
  const skipFileImages = nodePlacement || promptContext?.forkInputImages;
  const imagePayload: Awaited<ReturnType<typeof prepareCliPromptImagePayload>> = skipFileImages
    ? { prompt, imagePaths: [] as string[] }
    : await prepareCliPromptImagePayload({
        backend,
        prompt,
        imagePrompt: params.imagePrompt,
        workspaceDir: context.workspaceDir,
        agentId: params.agentId,
        config: params.config,
        images: params.images,
        imageOrder: params.imageOrder,
        mediaImageLayout: params.mediaImageLayout,
        media: params.media,
        preparedImages: options?.promptImages,
        structuredImages: Boolean(context.backendResolved.encodeInput),
        ...(imageTurnEntryId ? { imageTurnKey: hashCliImageTurnEntryId(imageTurnEntryId) } : {}),
      });
  prompt = imagePayload.prompt;
  if (options?.promptImageFailedCount) {
    prompt = `${prompt.trimEnd()}\n\n${buildPromptImageFailureNotice(options.promptImageFailedCount)}`;
  }
  const manualCompaction =
    params.controlOperation === "compact" ? context.backendResolved.manualCompaction : undefined;
  const invocationBackend = manualCompaction
    ? {
        ...backend,
        input: manualCompaction.input,
        systemPromptFileArg: manualCompaction.systemPromptFileArg ?? backend.systemPromptFileArg,
      }
    : backend;
  const inputImages = promptContext?.forkInputImages ?? imagePayload.images ?? [];
  const encodedInput =
    !nodePlacement && !manualCompaction
      ? context.backendResolved.encodeInput?.({ prompt, images: inputImages })
      : undefined;
  const { argsPrompt, stdin } = encodedInput
    ? { argsPrompt: undefined, stdin: encodedInput.stdin }
    : resolvePromptInput({ backend: invocationBackend, prompt });
  const baseArgs = useResume ? (backend.resumeArgs ?? backend.args ?? []) : (backend.args ?? []);
  const resolvedArgs = useResume
    ? baseArgs.map((entry) => entry.replaceAll("{sessionId}", resolvedSessionId ?? ""))
    : baseArgs;
  const baseArgsWithSkills =
    !nodePlacement && context.claudeSkillsPlugin.args.length > 0
      ? [...resolvedArgs, ...context.claudeSkillsPlugin.args]
      : resolvedArgs;

  const cliLiveOwnerKey = buildCliLiveOwnerKey(params);
  const queueKey = resolveCliRunQueueKey({
    backendId: context.backendResolved.id,
    liveSession: backend.liveSession,
    serialize: backend.serialize,
    runId: params.runId,
    workspaceDir: context.workspaceDir,
    cliSessionId: useResume ? resolvedSessionId : undefined,
    ownerKey: cliLiveOwnerKey,
  });
  // Plugin-owned transports own their child/session lifecycle; their MCP grant
  // still needs the per-turn capture key used by other non-live executions.
  const useManagedClaudeLiveSession =
    usePluginOwnedExecution && acceptsCliLiveSession(context) && !params.onSuccessfulAuthBinding;
  // Fresh-session retries invoke this function again. Keep one helper per
  // observable CLI attempt so every started call retains its own terminal event.
  const sentPrompt = composeCliPromptContext(prompt, promptContext);
  options?.onPromptPrepared?.(sentPrompt);
  const diagnostics = createClaudeCliModelCallDiagnostics({
    context,
    prompt: sentPrompt,
    systemPrompt: systemPromptArg ?? undefined,
    transport: nodePlacement
      ? "paired-node-cli"
      : useManagedClaudeLiveSession
        ? "stdio-live"
        : "stdio",
  });
  let completedOutput: CliOutput | undefined;
  let executionError: unknown;
  let outerCleanupError: Error | undefined;
  let forkResumeClaimed = false;
  let forkSuccessorObserved = false;
  let openingFork: LiveCliForkRequester["opening"];
  const run = params.admittedRunContext.operationalRunInstance;
  let forkSuccessorPersistence: Promise<void> | undefined;
  const observeForkSuccessor = (sessionId: string) => {
    if (
      forkSuccessorObserved ||
      !forkResumeClaimed ||
      !resolvedSessionId ||
      sessionId === resolvedSessionId
    ) {
      return;
    }
    forkSuccessorObserved = true;
    if (openingFork) {
      openingFork.successorSessionId = sessionId;
    }
    forkSuccessorPersistence = params.persistCliSessionForkSuccessor?.(sessionId);
    void forkSuccessorPersistence?.catch(() => undefined);
  };
  const finishForkSuccessorPersistence = async () => {
    try {
      await forkSuccessorPersistence;
    } catch (error) {
      forkSuccessorObserved = false;
      throw error;
    }
  };
  const executeAttempt = async (): Promise<CliOutput> => {
    await context.preparedBackend.beforeExecution?.();
    if (!nodePlacement && !usePluginOwnedExecution && shouldSendSystemPrompt) {
      systemPromptFile = await writeCliSystemPromptFile({
        backend,
        systemPrompt: systemPromptArg,
      });
    }
    if (!nodePlacement && shouldSendSystemPrompt && resolvedSessionId && !params.controlOperation) {
      rememberNativeSessionSystemPrompt(
        context.backendResolved.id,
        resolvedSessionId,
        systemPromptArg,
      );
    }
    const cliTurnStartedAt = Date.now();
    const restoreSkillEnv =
      params.skillsSnapshot && !params.controlOperation
        ? applySkillEnvOverridesFromSnapshot({
            snapshot: params.skillsSnapshot,
            config: params.config,
          })
        : undefined;
    let cleanupMcpCaptureAttempt: (() => Promise<void>) | undefined;
    let runOutput: CliOutput | undefined;
    let runError: unknown;
    let runFailed = false;
    const recordRunError = (error: unknown) => {
      if (!runFailed) {
        runFailed = true;
        runError = error;
      }
    };
    const toolTracking = createCliToolTracking(context);
    const events = createCliEventHandlers({
      context,
      toolTracking,
      getRunState: () => ({ failed: runFailed, error: runError }),
    });
    try {
      const logOutputText = isTruthyEnvValue(process.env[CLI_BACKEND_LOG_OUTPUT_ENV]);
      const outputMode =
        encodedInput?.output ??
        (useResume ? (backend.resumeOutput ?? backend.output) : backend.output);
      const initialGatewayCaptureKey =
        nodePlacement || !context.mcpDeliveryCapture ? undefined : crypto.randomUUID();
      const mcpCaptureAttempt = nodePlacement
        ? { env: {}, cleanup: undefined }
        : await prepareCliBundleMcpCaptureAttempt({
            preparedBackend: context.preparedBackend,
            captureKey: initialGatewayCaptureKey,
          });
      cleanupMcpCaptureAttempt = mcpCaptureAttempt.cleanup;
      const preparedBackendEnv = context.preparedBackend.env ?? {};
      const { env, selectedClaudeClearEnv } = resolveCliChildEnv(
        context.preparedBackend,
        { ...mcpCaptureAttempt.env, ...localProcessEnv },
        !nodePlacement
          ? await prepareAgentExecScratch(
              params.sessionEntry?.sessionRoot ?? context.cwd ?? context.workspaceDir,
            )
          : undefined,
      );
      const nodeEnvEntries = Object.entries(preparedBackendEnv).filter(([key]) =>
        NODE_CLAUDE_FORWARD_ENV_KEYS.has(key),
      );
      const nodeEnv = nodePlacement
        ? {
            ...Object.fromEntries(nodeEnvEntries),
            ...resolveNodeClaudeAuthEnv(context),
          }
        : undefined;
      const nodeRuntimeClearEnv = nodePlacement
        ? [...NODE_CLAUDE_FORWARD_ENV_KEYS].filter((key) => backend.clearEnv?.includes(key))
        : [];
      const nodeClearEnv = [
        ...new Set([...(selectedClaudeClearEnv ?? []), ...nodeRuntimeClearEnv]),
      ];

      let executionCommand = backend.command;
      let executionArgv0: string | undefined;
      let executionLeadingArgv: readonly string[] = [];
      context.runtimeOwnerFingerprint = undefined;
      context.runtimeArtifactFingerprint = undefined;
      const exactToolAvailabilityVersionPolicy = params.cliToolAvailability
        ? context.backendResolved.runtimeArtifact?.exactToolAvailabilityVersionPolicy
        : undefined;
      if (exactToolAvailabilityVersionPolicy && nodePlacement) {
        throw exactToolAvailabilityError({
          code: "unsupported",
          isolatedCompletion: params.isolatedCompletion === true,
          message: `CLI backend ${context.backendResolved.id} cannot verify its exact tool-availability runtime on a paired node`,
        });
      }
      if (
        (params.onSuccessfulAuthBinding || exactToolAvailabilityVersionPolicy) &&
        !nodePlacement
      ) {
        const executableIdentity = await resolveCliExecutableIdentity({
          command: backend.command,
          cwd: context.cwd ?? context.workspaceDir,
          env,
          ...(context.backendResolved.runtimeArtifact
            ? { runtimeArtifact: context.backendResolved.runtimeArtifact }
            : {}),
        });
        if (!executableIdentity) {
          throw exactToolAvailabilityError({
            code: "runtime-unavailable",
            isolatedCompletion:
              params.isolatedCompletion === true &&
              exactToolAvailabilityVersionPolicy !== undefined,
            message: `CLI backend ${context.backendResolved.id} executable cannot be bound to one durable absolute owner`,
          });
        }
        if (exactToolAvailabilityVersionPolicy) {
          const artifact = executableIdentity.runtimeArtifact;
          const packageVersion =
            artifact?.kind === "package-tree" ? artifact.packageVersion : undefined;
          const parsedVersion = packageVersion ? parseSemver(packageVersion) : null;
          const prereleaseChannel = parsedVersion?.prerelease[0];
          const minimumVersion =
            parsedVersion?.prerelease.length === 0
              ? exactToolAvailabilityVersionPolicy.stableMinimum
              : typeof prereleaseChannel === "string"
                ? exactToolAvailabilityVersionPolicy.prereleaseMinimums?.[prereleaseChannel]
                : undefined;
          const comparison =
            packageVersion && minimumVersion
              ? compareValidSemver(packageVersion, minimumVersion)
              : null;
          if (comparison === null || comparison < 0) {
            throw exactToolAvailabilityError({
              code: "unsupported",
              isolatedCompletion: params.isolatedCompletion === true,
              message: `CLI backend ${context.backendResolved.id} requires a supported package version for exact per-run tool availability${minimumVersion ? ` (requires >=${minimumVersion}` : " (unsupported release line"}${packageVersion ? `; found ${packageVersion})` : ")"}`,
            });
          }
        }
        executionCommand = executableIdentity.invocation.command;
        executionArgv0 = executableIdentity.invocation.argv0;
        executionLeadingArgv = executableIdentity.invocation.leadingArgv;
        context.runtimeArtifactFingerprint = fingerprintCliRuntimeArtifact({
          provider: params.provider,
          backendId: context.backendResolved.id,
          executableIdentity,
        });
        if (params.onSuccessfulAuthBinding && !context.authBindingFingerprint) {
          context.runtimeOwnerFingerprint = await resolveCliRuntimeOwnerFingerprint({
            provider: params.provider,
            config: params.config ?? context.contextEngineConfig,
            ...(context.agentDir ? { agentDir: context.agentDir } : {}),
            agentId: params.agentId,
            runtimeOwnerId: context.backendResolved.id,
            ...(context.effectiveAuthProfileId
              ? { authProfileId: context.effectiveAuthProfileId }
              : {}),
            ...(context.authBindingSkipsLocalCredential ? { skipLocalCredential: true } : {}),
            runtimeArtifactFingerprint: context.runtimeArtifactFingerprint,
          });
        }
      }
      const prepareUserSettingsAttempt = context.preparedBackend.prepareUserSettingsAttempt;
      if (
        prepareUserSettingsAttempt &&
        !nodePlacement &&
        params.cliToolAvailability === undefined &&
        params.isolatedCompletion !== true
      ) {
        const userSettingsAttempt = await prepareUserSettingsAttempt({
          backendPreparedEnv: context.preparedBackend.backendPreparedEnv,
          resolvePackageVersion: async () => {
            const identity = await resolveCliExecutableIdentity({
              command: backend.command,
              cwd: context.cwd ?? context.workspaceDir,
              env,
              ...(context.backendResolved.runtimeArtifact
                ? { runtimeArtifact: context.backendResolved.runtimeArtifact }
                : {}),
            });
            const artifact = identity?.runtimeArtifact;
            return artifact?.kind === "package-tree" ? artifact.packageVersion : undefined;
          },
          ...(initialGatewayCaptureKey ? { captureKey: initialGatewayCaptureKey } : {}),
        });
        if (userSettingsAttempt) {
          const cleanupCaptureFiles = cleanupMcpCaptureAttempt;
          cleanupMcpCaptureAttempt = async () => {
            await Promise.all([cleanupCaptureFiles?.(), userSettingsAttempt.cleanup()]);
          };
          Object.assign(env, userSettingsAttempt.env);
        }
      }
      if (!nodePlacement && context.backendResolved.validateExecution) {
        const cwd = context.cwd ?? context.workspaceDir;
        const invocation = resolveCliExecutionInvocation({ command: executionCommand, cwd, env });
        executionCommand = invocation.command;
        executionLeadingArgv = [...invocation.leadingArgv, ...executionLeadingArgv];
        const assertAdmitted = resolveAdmittedRunActiveAssertion(
          params.admittedRunContext,
          params.abortSignal,
        );
        if (!assertAdmitted) {
          throw new Error("CLI run admission is closed");
        }
        assertAdmitted();
        try {
          await context.backendResolved.validateExecution({
            command: executionCommand,
            leadingArgv: resolveCliValidationLeadingArgv({
              command: executionCommand,
              leadingArgv: executionLeadingArgv,
              args: resolvedArgs,
            }),
            args: resolvedArgs,
            cwd,
            env,
            abortSignal: params.abortSignal,
          });
        } catch (error) {
          params.abortSignal?.throwIfAborted();
          throw exactToolAvailabilityError({
            code: "unsupported",
            isolatedCompletion: params.isolatedCompletion === true,
            message: formatErrorMessage(error),
          });
        }
      }
      // Process supervision can add a scope wait after the CLI queue and backend setup.
      const resolveExecutionArgs = () => {
        const resolvedExecutionArgs = context.backendResolved.resolveExecutionArgs?.({
          config: params.config,
          agentId: params.agentId,
          workspaceDir: context.workspaceDir,
          provider: params.provider,
          modelId: context.modelId,
          authProfileId: context.effectiveAuthProfileId,
          thinkingLevel:
            params.thinkLevel === "ultra" || params.thinkLevel === "persistent"
              ? context.providerThinkingLevel
              : params.thinkLevel,
          fastMode:
            params.fastMode === undefined
              ? undefined
              : resolveFastModeForElapsed({
                  mode: params.fastMode,
                  startedAtMs: params.fastModeStartedAtMs ?? context.started,
                  fastAutoOnSeconds: params.fastModeAutoOnSeconds,
                }).enabled,
          executionMode: params.executionMode ?? "agent",
          // Node runs project the native subset only: gateway-loopback MCP tools do
          // not exist on the node, and auto-approval must not cross that boundary.
          toolAvailability:
            params.cliToolAvailability && nodePlacement
              ? { native: params.cliToolAvailability.native, openClaw: [] }
              : params.cliToolAvailability,
          hostOwnedTools: context.hostOwnedTools,
          useResume,
          ...(params.controlOperation === "compact" ? { controlOperation: "compact" } : {}),
          baseArgs: baseArgsWithSkills,
        });
        if (
          params.cliToolAvailability &&
          context.backendResolved.toolAvailabilityEnforcement === "execution-args" &&
          !resolvedExecutionArgs
        ) {
          throw new Error(
            `CLI backend ${context.backendResolved.id} did not enforce exact per-run tool availability`,
          );
        }
        const executionBaseArgs = nodePlacement
          ? stripGatewayLocalClaudeArgs(resolvedExecutionArgs ?? baseArgsWithSkills)
          : (resolvedExecutionArgs ?? baseArgsWithSkills);
        const args = buildCliArgs({
          backend: nodePlacement
            ? { ...backend, systemPromptArg: undefined, systemPromptFileArg: undefined }
            : invocationBackend,
          baseArgs: [...executionBaseArgs, ...(encodedInput?.args ?? [])],
          modelId: context.normalizedModel,
          sessionId: resolvedSessionId,
          systemPrompt: nodePlacement || usePluginOwnedExecution ? undefined : systemPromptArg,
          systemPromptFilePath: systemPromptFile?.filePath,
          imagePaths: imagePayload.imagePaths,
          promptArg: argsPrompt,
          useResume,
          forkResume: params.forkCliSessionOnResume,
          resumeAt: params.cliSessionResumeAt,
          sendSystemPromptOnResume: resendSystemPromptForSoftResume,
        });

        return args;
      };
      const runTimeoutOverrideMs = resolveCliRunTimeoutOverrideMs(params);
      const noOutputTimeoutMs = resolveCliNoOutputTimeoutMs({
        backend,
        timeoutMs: params.timeoutMs,
        expectedQuiet: params.controlOperation === "compact",
        runTimeoutOverrideMs,
        useResume,
        trigger: params.trigger,
      });
      if (context.trajectoryRecorder) {
        recordCliTrajectoryEvent(context.trajectoryRecorder, "prompt.submitted", {
          prompt: sentPrompt,
          ...(systemPromptArg ? { systemPrompt: systemPromptArg } : {}),
          imagesCount: inputImages.length || imagePayload.imagePaths?.length || 0,
        });
      }
      runOutput = await executeCliProcess({
        context,
        backend,
        events,
        toolTracking,
        diagnostics,
        nodePlacement,
        nodeSystemPrompt,
        nodeEnv: nodeEnv && Object.keys(nodeEnv).length > 0 ? nodeEnv : undefined,
        nodeClearEnv: nodeClearEnv.length > 0 ? nodeClearEnv : undefined,
        useManagedClaudeLiveSession,
        initialGatewayCaptureKey,
        useResume,
        cliSessionIdToUse,
        resolvedSessionId,
        executionCommand,
        executionArgv0,
        executionLeadingArgv,
        resolveExecutionArgs,
        env,
        prompt,
        images: inputImages,
        ...(promptContext ? { promptContext } : {}),
        argsPrompt,
        stdin,
        noOutputTimeoutMs,
        outputMode,
        logOutputText,
        cliTurnStartedAt,
        observeForkSuccessor,
        options,
      });
    } catch (error) {
      recordRunError(error);
    } finally {
      await toolTracking.finishDeliveryTracking({
        useManagedClaudeLiveSession,
        recordRunError,
      });
      toolTracking.finalizeCapture(events.finalizeParsedTools);
      try {
        await runCliCleanup(params, "cli-mcp-capture", async () => {
          await cleanupMcpCaptureAttempt?.();
        });
      } catch (error) {
        recordRunError(error);
      }
      try {
        await runCliCleanup(params, "cli-skill-env", async () => {
          restoreSkillEnv?.();
        });
      } catch (error) {
        recordRunError(error);
      }
    }
    if (runFailed) {
      const refused = readCliStreamRefusalOutput(runError);
      if (refused) {
        const { acceptedSessionSpawns } = toolTracking.withExecutionEvidence(refused);
        recordCliStreamRefusalToolEffects(runError, {
          toolSummary: events.getToolSummary(),
          ...(acceptedSessionSpawns ? { acceptedSessionSpawns } : {}),
        });
      }
      // A timeout after the turn started a tool, from the run deadline or the no-output
      // watchdog, cannot move to another model: it would restart the task and repeat those
      // tool effects (#203465). Timeouts before any tool still fall back (#186915).
      const timeoutError = findCliTimeoutError(runError);
      if (timeoutError && events.getToolSummary().calls > 0) {
        recordModelFallbackStop(timeoutError);
      }
      throw toolTracking.attachDeliveryEvidence(runError);
    }
    if (!runOutput) {
      throw new Error("CLI run completed without output");
    }
    const nativeCompaction = events.getNativeCompaction();
    return toolTracking.withExecutionEvidence({
      ...runOutput,
      toolSummary: events.getToolSummary(),
      ...(nativeCompaction ? { nativeCompaction } : {}),
    });
  };
  try {
    completedOutput = await enqueueCommandInLane(
      `cli:${queueKey}`,
      () => {
        const runQueuedAttempt = async () => {
          params.assertCurrent?.();
          const assertAdmitted = resolveAdmittedRunActiveAssertion(
            params.admittedRunContext,
            params.abortSignal,
          );
          if (!assertAdmitted) {
            throw new Error("CLI run admission is closed");
          }
          assertAdmitted();
          if (params.lifecycleGeneration) {
            assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration);
          }
          diagnostics?.emitStarted();
          if (params.controlOperation === "compact") {
            // A one-shot compactor rewrites persisted history behind the warm process.
            await restartCliLiveSession(context);
          }
          if (params.forkCliSessionOnResume && useResume) {
            // A session fork keeps no successor; the successor check below still proves the
            // CLI branched instead of writing into the source session.
            const hiddenFork = params.controlOperation === "fork";
            if (!hiddenFork && !params.persistCliSessionForkSuccessor) {
              throw new Error("CLI session fork successor persistence is unavailable");
            }
            forkResumeClaimed = hiddenFork || (await params.claimCliSessionFork?.()) === true;
            if (!forkResumeClaimed) {
              throw new Error("CLI session fork marker is no longer available");
            }
            // The fork argument only applies at process startup; a cached warm child
            // would run inside the source session. Force a fresh spawn.
            await restartCliLiveSession(context);
            if (preparedResume && context.forkReplay && resolvedSessionId) {
              openingFork = {
                ...context.forkReplay,
                sourceSessionId: resolvedSessionId,
                // A request hook can remove or replace the prepared handoff.
                userEntryIds: sentForkHandoff ? context.forkReplay.userEntryIds : new Set(),
              };
            }
          }
          if (openingFork || sentImages) {
            openingCliForks.set(run, { opening: openingFork, sentImages });
          }
          return await executeAttempt();
        };
        // The retained consumer keeps every plugin call of this queued attempt, including
        // a fork-on-resume live-session restart, admitted across a plugin hot reload.
        const consumer = context.pluginExecutionConsumer;
        return consumer ? consumer.run(runQueuedAttempt) : runQueuedAttempt();
      },
      { abortSignal: params.abortSignal },
    );
    const checkpointId =
      completedOutput.sourceReplyCheckpoint?.resultId ?? completedOutput.resumeCheckpointId;
    if (!params.controlOperation && !nodePlacement && completedOutput.sessionId && checkpointId) {
      rememberNativeReplyPrompt(context, completedOutput.sessionId, checkpointId);
    }
    if (completedOutput.sessionId) {
      observeForkSuccessor(completedOutput.sessionId);
    }
    await finishForkSuccessorPersistence();
    if (forkResumeClaimed && !forkSuccessorObserved) {
      throw new Error("forked CLI session did not report a successor session id");
    }
  } catch (error) {
    executionError = error;
    diagnostics?.emitError(error);
    let failure = error;
    try {
      await finishForkSuccessorPersistence();
    } catch (persistenceError) {
      failure = new AggregateError(
        [error, persistenceError],
        "CLI turn failed and its fork successor could not be persisted",
        { cause: error },
      );
    }
    throw failure;
  } finally {
    if (openingFork || sentImages) {
      openingCliForks.delete(run);
    }
    try {
      await runCliCleanup(params, "cli-outer-resource", async () => {
        await systemPromptFile?.cleanup();
      });
    } catch (error) {
      if (completedOutput?.didSendViaMessagingTool) {
        cliBackendLog.warn(
          `CLI outer resource cleanup failed after confirmed message delivery: ${formatErrorMessage(error)}`,
        );
      } else if (executionError !== undefined) {
        cliBackendLog.warn(
          `CLI outer resource cleanup also failed after run error: ${formatErrorMessage(error)}`,
        );
      } else {
        outerCleanupError = toErrorObject(error, "CLI outer resource cleanup failed");
      }
    }
  }
  if (outerCleanupError) {
    options?.onPhase?.("cleanup");
    diagnostics?.emitError(outerCleanupError);
    throw outerCleanupError;
  }
  // Success stays provisional until persistence and cleanup finish; otherwise
  // a rejected turn would be exported as completed.
  diagnostics?.emitCompleted(completedOutput);
  if (context.trajectoryRecorder) {
    recordCliModelCompleted(context.trajectoryRecorder, completedOutput);
  }
  return completedOutput;
}
