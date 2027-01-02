import crypto from "node:crypto";
import { parse as parseSemver } from "semver";
import { sessionEntryForkedFromParent } from "../../config/sessions/session-entry-lineage.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import { isTruthyEnvValue } from "../../infra/env.js";
import { formatErrorMessage, toErrorObject } from "../../infra/errors.js";
import {
  getInstallationTarget,
  installationTargetEnv,
  LOCAL_INSTALLATION_TARGET_UNSUPPORTED,
} from "../../infra/installation-target-context.js";
import { resolveEnvironmentValue } from "../../infra/process-env.js";
import { compareValidSemver } from "../../infra/semver.js";
import type { ImageContent } from "../../llm/types.js";
import { readRuntimePromptImageFactIndexes } from "../../media/runtime-prompt-image-provenance.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import { buildTimeoutAbortSignal } from "../../utils/fetch-timeout.js";
import {
  readRunOperatorAuthority,
  resolveAdmittedRunActiveAssertion,
} from "../admitted-run-context.js";
import { rewrapToolWithBeforeToolCallHook } from "../agent-tools.before-tool-call.js";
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
import { emitContextHandoff } from "../harness/context-handoff.js";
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
import {
  attachCliMessagingDeliveryEvidence,
  getCliMessagingDeliveryEvidence,
} from "./delivery-evidence.js";
import { createCliEventHandlers } from "./execute-events.js";
import { NODE_CLAUDE_FORWARD_ENV_KEYS, resolveNodeClaudeAuthEnv } from "./execute-logging.js";
import { stripGatewayLocalClaudeArgs } from "./execute-node-claude.js";
import { buildCliToolHookContext, resolveLivePluginStart } from "./execute-plugin.js";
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
  isBundledGeminiCliBackend,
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
import { loadCliSessionPromptContext } from "./session-history.js";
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
  promptImages?: ImageContent[];
  promptImageFailedCount?: number;
  forkImages?: ImageContent[];
  onPhase?: (phase: "send" | "resolve" | "cleanup") => void;
  onPromptPrepared?: (prompt: string) => void;
};

export async function executePreparedCliRun(
  context: PreparedCliRunContext,
  cliSessionIdToUse?: string,
  options?: ExecutePreparedCliRunOptions,
): Promise<CliOutput> {
  const { params, executionTarget, backendResolved } = context;
  if (context.memoryScribe?.sources) {
    const hookContext = buildCliToolHookContext(context);
    const deadline = buildTimeoutAbortSignal({
      timeoutMs: params.timeoutMs,
      signal: params.abortSignal,
      logTimeout: false,
    });
    const { text, usage } = await context.memoryScribe
      .runSelected({
        tools: (context.memoryImportTools ?? []).map((tool) =>
          rewrapToolWithBeforeToolCallHook(tool, hookContext),
        ),
        instructions: params.userTurnTranscriptRecorder?.message?.content,
        provider: params.provider,
        model: context.modelId,
        agentId: params.agentId,
        config: params.config,
        authProfileId: context.effectiveAuthProfileId,
        operatorAuthority: readRunOperatorAuthority(params),
        abortSignal: deadline.signal,
        assertCurrent: params.assertCurrent,
        timeoutMs: params.timeoutMs,
      })
      .finally(deadline.cleanup);
    return { text, usage, diagnosticUsage: usage };
  }
  const { backend } = context.preparedBackend;
  const cwd = context.cwd ?? context.workspaceDir;
  const isClaudeCli = isClaudeCliBackendId(backendResolved.id);
  const localProcess = executionTarget.kind === "process";
  const localProcessEnv = installationTargetEnv(getInstallationTarget());
  const nodePlacement = executionTarget.kind === "node" ? executionTarget.placement : null;
  if (localProcessEnv && nodePlacement) {
    throw new Error(LOCAL_INSTALLATION_TARGET_UNSUPPORTED);
  }
  const usePluginOwnedExecution = executionTarget.kind === "plugin";
  const { sessionId: resolvedSessionId, isNew } = resolveSessionIdToSend({
    backend,
    cliSessionId: cliSessionIdToUse,
  });
  const resumeArgs =
    cliSessionIdToUse && resolvedSessionId && backend.resumeArgs?.length
      ? backend.resumeArgs.map((entry) => entry.replaceAll("{sessionId}", resolvedSessionId))
      : undefined;
  const useResume = resumeArgs !== undefined;
  if (
    params.cliMcpStartup &&
    (!useResume ||
      params.forkCliSessionOnResume ||
      !localProcess ||
      cliMcpCatalogDigest(resolvedSessionId, context.systemPromptReport) !==
        params.cliMcpStartup.digest)
  ) {
    throw new Error("Cannot resume the CLI requester in its original native session");
  }
  const resendSystemPromptForSoftResume = context.reusableCliSession.mode === "reuse-with-drift";
  let systemPromptFile: Awaited<ReturnType<typeof writeCliSystemPromptFile>> | undefined;

  const attemptPrompt = cliSessionIdToUse
    ? params.prompt
    : (context.openClawHistoryPrompt ?? params.prompt);
  const preparedSessionId = resolveCliSessionId(context.reusableCliSession);
  const resumesPreparedSession = useResume && cliSessionIdToUse === preparedSessionId;
  const binding = params.cliSessionBinding;
  const preparedResume =
    resumesPreparedSession &&
    (params.forkCliSessionOnResume
      ? binding?.forkNextResume && params.cliSessionResumeAt === binding.resumeCheckpointId
      : !binding?.forkNextResume);
  const preparedFresh = !cliSessionIdToUse && !preparedSessionId;
  const historyImages = cliSessionIdToUse ? undefined : context.historyImages;
  const retryResumeContext =
    context.resumeContext &&
    context.cliHistoryAdmission?.replaysHistory &&
    resumesPreparedSession &&
    params.forkCliSessionOnResume &&
    binding &&
    !binding.forkNextResume &&
    params.cliSessionResumeAt === binding.resumeCheckpointId
      ? (
          await loadCliSessionPromptContext({
            ...params,
            nativeSessionId: cliSessionIdToUse,
            cliSessionBinding: { ...binding, forkNextResume: true },
            forkRequesterUserEntryId:
              params.userTurnTranscriptRecorder?.getAdmissionReceipt()?.entryId,
          })
        ).resumeContext
      : undefined;
  const handoff = historyImages
    ? "Screenshots refer to the numbered attachments in the recovered history."
    : preparedResume || preparedFresh
      ? context.resumeContext
      : (retryResumeContext ?? context.freshForkImageContext);
  const { contextEngineSystemPromptAddition, promptContext: privateContext } = context;
  let prompt = attemptPrompt;
  let prependContext = privateContext?.prependContext;
  if (usePluginOwnedExecution) {
    prependContext = [contextEngineSystemPromptAddition, prependContext, handoff]
      .filter(Boolean)
      .join("\n\n");
  } else {
    prompt = composeCliPromptContext(prompt, {
      prependContext: [contextEngineSystemPromptAddition, handoff].filter(Boolean).join("\n\n"),
    });
  }
  const transformInput = (text: string) =>
    applyPluginTextReplacements(text, backendResolved.textTransforms?.input);
  if (params.controlOperation === undefined) {
    prompt = transformInput(prompt);
  }
  let promptContext: PreparedCliRunContext["promptContext"];
  if (prependContext) {
    promptContext = { prependContext: transformInput(prependContext) };
  }
  if (privateContext?.appendContext) {
    promptContext = {
      ...promptContext,
      appendContext: transformInput(privateContext.appendContext),
    };
  }
  if (context.beforeModelRequest) {
    const request = await context.beforeModelRequest(
      toCliModelRequestPayload(prompt, promptContext),
    );
    prompt = request.prompt;
    promptContext = readCliPromptContext(request);
  }
  const sentForkHandoff =
    handoff &&
    (usePluginOwnedExecution ? promptContext?.prependContext : prompt)?.includes(handoff);
  if (
    nodePlacement &&
    (params.images?.length ||
      (params.mediaImageLayout
        ? params.mediaImageLayout.slots.length > 0
        : hasHydratableMediaImages(params.media)) ||
      (params.imagePrompt && detectImageReferences(params.imagePrompt).length > 0))
  ) {
    throw new Error("paired-node Claude CLI sessions do not support attachments or images");
  }
  const imageTurnEntryId = isClaudeCli
    ? params.userTurnTranscriptRecorder?.getAdmissionReceipt()?.entryId
    : undefined;
  const imagePayloadInput = {
    backend,
    escapeFileReferences: Boolean(params.cliToolAvailability) && backend.imageArg === "@",
    geminiImageReferences: isBundledGeminiCliBackend(backendResolved),
    imagePrompt: params.imagePrompt,
    workspaceDir: context.workspaceDir,
    agentId: params.agentId,
    config: params.config,
    images: params.images,
    imageOrder: params.imageOrder,
    mediaImageLayout: params.mediaImageLayout,
    media: params.media,
    structuredImages: Boolean(backendResolved.encodeInput || backendResolved.openInputSession),
    ...(imageTurnEntryId ? { imageTurnKey: hashCliImageTurnEntryId(imageTurnEntryId) } : {}),
  };
  let imagePayload: Awaited<ReturnType<typeof prepareCliPromptImagePayload>> = nodePlacement
    ? { prompt, imagePaths: [] }
    : await prepareCliPromptImagePayload({
        ...imagePayloadInput,
        prompt,
        preparedImages: options?.promptImages,
      });
  const promptWithoutImages = prompt;
  prompt = imagePayload.prompt;
  let sentImages: LiveCliForkRequester["sentImages"] =
    preparedFresh &&
    (context.forkImageSources || context.cliHistoryAdmission?.liveForkRequester?.sentImages)
      ? []
      : undefined;
  const forkImages = params.controlOperation === "fork" ? historyImages : options?.forkImages;
  let imageNotice: ((fileReferences?: boolean) => string) | undefined;
  if (sentForkHandoff && forkImages) {
    const current = imagePayload.images ?? options?.promptImages ?? [];
    const inherited = selectCliForkImages(prompt, current, forkImages);
    promptContext ??= {};
    let notice: ((fileReferences?: boolean) => string) | undefined;
    const numberedImages = historyImages ?? context.forkImages ?? forkImages;
    const imageFactIndexes = readRuntimePromptImageFactIndexes(numberedImages);
    if (historyImages || imageFactIndexes || !numberedImages.length) {
      const numbers = (imageFactIndexes ?? []).flatMap((index, i) =>
        index !== null && inherited.includes(numberedImages[i]!) ? [index + 1] : [],
      );
      notice = (fileReferences = false) =>
        `${fileReferences ? "Screenshot file references" : "Attached screenshots"} in order: ${numbers.join(", ") || "none"}. Other numbered screenshots are unavailable.`;
    } else if (inherited.length < (context.forkImages?.length ?? 0)) {
      notice = () => "[Some requester images exceeded the fork image budget.]";
    }
    if (localProcess && !backendResolved.encodeInput && !backendResolved.openInputSession) {
      if (notice || inherited.length) {
        imagePayload = await prepareCliPromptImagePayload({
          ...imagePayloadInput,
          prompt: composeCliPromptContext(promptWithoutImages, { appendContext: notice?.() }),
          preparedImages:
            options?.promptImages || inherited.length ? [...inherited, ...current] : undefined,
        });
        prompt = imagePayload.prompt;
      }
    } else {
      if (notice && localProcess) {
        imageNotice = notice;
      } else if (notice) {
        promptContext.appendContext = [promptContext.appendContext, notice()]
          .filter(Boolean)
          .join("\n\n");
      }
      if (inherited.length) {
        promptContext.forkInputImages = [...inherited, ...current];
      }
    }
    if (inherited.length) {
      sentImages = inherited.flatMap((image) => context.forkImageSources?.get(image) ?? []);
    }
  }
  if (options?.promptImageFailedCount) {
    prompt = `${prompt.trimEnd()}\n\n${buildPromptImageFailureNotice(options.promptImageFailedCount)}`;
  }
  const manualCompaction =
    params.controlOperation === "compact" ? backendResolved.manualCompaction : undefined;
  const invocationBackend = manualCompaction
    ? {
        ...backend,
        input: manualCompaction.input,
        systemPromptFileArg: manualCompaction.systemPromptFileArg ?? backend.systemPromptFileArg,
      }
    : backend;
  const inputImages = promptContext?.forkInputImages ?? imagePayload.images ?? [];
  const liveSessionStart =
    acceptsCliLiveSession(context) && !params.onSuccessfulAuthBinding
      ? resolveLivePluginStart(context)
      : undefined;
  const encodeInput = !nodePlacement && !manualCompaction ? backendResolved.encodeInput : undefined;
  const encodeLiveInput =
    liveSessionStart === "handoff" && encodeInput
      ? () => encodeInput({ prompt, images: inputImages })
      : undefined;
  if (!liveSessionStart && encodeInput && params.beforePrompt) {
    await params.beforePrompt();
  }
  const prepareInput = async () => {
    const imagePrompt = imageNotice
      ? composeCliPromptContext(prompt, { appendContext: imageNotice() })
      : prompt;
    const inputSession =
      localProcess && !manualCompaction
        ? backendResolved.openInputSession?.({
            prompt: imagePrompt,
            images: inputImages,
            cwd,
            ...(historyImages?.length &&
            !imagePayload.images?.length &&
            params.controlOperation !== "fork" &&
            !sessionEntryForkedFromParent(params.sessionEntry)
              ? { recoveredImages: true }
              : {}),
            getEnv: resolveEnvironmentValue.bind(
              undefined,
              resolveCliChildEnv(context.preparedBackend, localProcessEnv).env,
            ),
          })
        : undefined;
    const encodedInput =
      !liveSessionStart && !inputSession
        ? encodeInput?.({ prompt: imagePrompt, images: inputImages })
        : undefined;
    if (
      localProcess &&
      backendResolved.openInputSession &&
      !inputSession &&
      !encodedInput &&
      inputImages.length > 0
    ) {
      try {
        imagePayload = await prepareCliPromptImagePayload({
          ...imagePayloadInput,
          prompt: imageNotice
            ? composeCliPromptContext(prompt, {
                appendContext: `${imageNotice(true)} These are file references, not inline images. If their contents are not visible, report the screenshots as unavailable.`,
              })
            : prompt,
          preparedImages: inputImages.map((image) => ({
            type: "image" as const,
            data: image.data,
            mimeType: image.mimeType,
          })),
          structuredImages: false,
        });
      } catch (error) {
        if (!historyImages?.length || sessionEntryForkedFromParent(params.sessionEntry)) {
          throw error;
        }
        imagePayload = await prepareCliPromptImagePayload({
          ...imagePayloadInput,
          prompt: composeCliPromptContext(prompt, {
            appendContext:
              "Earlier screenshots are unavailable. Any newly attached images are listed below.",
          }),
          preparedImages: imagePayload.images ?? options?.promptImages ?? [],
          structuredImages: false,
        });
      }
      prompt = imagePayload.prompt;
    } else {
      prompt = imagePrompt;
    }
    // The node accepts only flags in argv. Even native commands like /compact
    // travel through its stdin field, regardless of the local backend's input mode.
    const { argsPrompt, stdin } = nodePlacement
      ? { argsPrompt: undefined, stdin: prompt }
      : encodedInput || inputSession
        ? { argsPrompt: undefined, stdin: encodedInput?.stdin }
        : resolvePromptInput({ backend: invocationBackend, prompt });
    const sentPrompt = composeCliPromptContext(prompt, promptContext);
    options?.onPromptPrepared?.(sentPrompt);
    return { argsPrompt, stdin, inputSession, encodedInput, sentPrompt };
  };
  const resolvedArgs = resumeArgs ?? backend.args ?? [];
  const baseArgsWithSkills =
    !nodePlacement && context.claudeSkillsPlugin.args.length > 0
      ? [...resolvedArgs, ...context.claudeSkillsPlugin.args]
      : resolvedArgs;

  const cliLiveOwnerKey = buildCliLiveOwnerKey(params);
  const queueKey = resolveCliRunQueueKey({
    backendId: backendResolved.id,
    liveSession: backend.liveSession,
    serialize: backend.serialize,
    runId: params.runId,
    workspaceDir: context.workspaceDir,
    cliSessionId: useResume ? resolvedSessionId : undefined,
    ownerKey: cliLiveOwnerKey,
  });
  let diagnostics: ReturnType<typeof createClaudeCliModelCallDiagnostics>;
  const assertAdmitted = () => {
    const assertActive = resolveAdmittedRunActiveAssertion(
      params.admittedRunContext,
      params.abortSignal,
    );
    if (!assertActive) {
      throw new Error("CLI run admission is closed");
    }
    assertActive();
  };
  let completedOutput: CliOutput | undefined;
  let executionError: unknown;
  let outerCleanupError: Error | undefined;
  let forkResumeClaimed = false;
  let forkSuccessorSessionId: string | undefined;
  let openingFork: LiveCliForkRequester["opening"];
  const run = params.admittedRunContext.operationalRunInstance;
  let forkSuccessorPersistence: Promise<void> | undefined;
  const resolveForkSuccessor = (sessionId?: string) =>
    forkResumeClaimed && resolvedSessionId && sessionId !== resolvedSessionId
      ? sessionId
      : undefined;
  const observeForkSuccessor = (sessionId: string) => {
    if (forkSuccessorSessionId || !resolveForkSuccessor(sessionId)) {
      return;
    }
    forkSuccessorSessionId = sessionId;
    if (openingFork) {
      openingFork.successorSessionId = sessionId;
    }
    forkSuccessorPersistence = params.persistCliSessionForkSuccessor?.(sessionId);
    void forkSuccessorPersistence?.catch(() => undefined);
  };
  const takeForkSuccessorPersistence = () => {
    const pending = forkSuccessorPersistence;
    forkSuccessorPersistence = undefined;
    return pending;
  };
  const executeAttempt = async (systemPromptArg: string | null): Promise<CliOutput> => {
    const sendSystemPrompt =
      !useResume || backend.systemPromptWhen === "always" || resendSystemPromptForSoftResume
        ? systemPromptArg
        : null;
    await context.preparedBackend.beforeExecution?.();
    const { argsPrompt, stdin, inputSession, encodedInput, sentPrompt } = await prepareInput();
    diagnostics = createClaudeCliModelCallDiagnostics({
      context,
      prompt: sentPrompt,
      systemPrompt: systemPromptArg ?? undefined,
      transport: nodePlacement ? "paired-node-cli" : liveSessionStart ? "stdio-live" : "stdio",
    });
    diagnostics?.emitStarted();
    if (localProcess && sendSystemPrompt) {
      systemPromptFile = await writeCliSystemPromptFile({
        backend,
        systemPrompt: sendSystemPrompt,
      });
    }
    const cliTurnStartedAt = Date.now();
    let cleanupMcpCaptureAttempt: (() => Promise<void>) | undefined;
    let runOutput: CliOutput | undefined;
    let replySessionId: string | undefined;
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
        inputSession?.output ??
        encodedInput?.output ??
        (useResume ? backend.resumeOutput : undefined) ??
        backend.output;
      const initialGatewayCaptureKey =
        nodePlacement || !context.mcpDeliveryCapture ? undefined : crypto.randomUUID();
      const mcpCaptureAttempt = nodePlacement
        ? { env: {}, cleanup: undefined }
        : await prepareCliBundleMcpCaptureAttempt({
            preparedBackend: context.preparedBackend,
            captureKey: initialGatewayCaptureKey,
          });
      cleanupMcpCaptureAttempt = mcpCaptureAttempt.cleanup;
      const { env, selectedClaudeClearEnv } = resolveCliChildEnv(
        context.preparedBackend,
        { ...mcpCaptureAttempt.env, ...localProcessEnv },
        !nodePlacement
          ? await prepareAgentExecScratch(params.sessionEntry?.sessionRoot ?? cwd)
          : undefined,
      );
      let nodeEnv: Record<string, string> | undefined;
      let nodeClearEnv: string[] | undefined;
      if (nodePlacement) {
        const forwarded = Object.entries(context.preparedBackend.env ?? {}).filter(([key]) =>
          NODE_CLAUDE_FORWARD_ENV_KEYS.has(key),
        );
        const overrides = {
          ...Object.fromEntries(forwarded),
          ...resolveNodeClaudeAuthEnv(context),
        };
        const clear = selectedClaudeClearEnv
          ? [...selectedClaudeClearEnv]
          : [...NODE_CLAUDE_FORWARD_ENV_KEYS].filter((key) => backend.clearEnv?.includes(key));
        nodeEnv = Object.keys(overrides).length ? overrides : undefined;
        nodeClearEnv = clear.length ? clear : undefined;
      }

      let executionCommand = backend.command;
      let executionArgv0: string | undefined;
      let executionLeadingArgv: readonly string[] = [];
      context.runtimeOwnerFingerprint = undefined;
      context.runtimeArtifactFingerprint = undefined;
      const exactToolAvailabilityVersionPolicy = params.cliToolAvailability
        ? backendResolved.runtimeArtifact?.exactToolAvailabilityVersionPolicy
        : undefined;
      if (exactToolAvailabilityVersionPolicy && nodePlacement) {
        throw exactToolAvailabilityError({
          code: "unsupported",
          isolatedCompletion: params.isolatedCompletion === true,
          message: `CLI backend ${backendResolved.id} cannot verify its exact tool-availability runtime on a paired node`,
        });
      }
      if (
        (params.onSuccessfulAuthBinding || exactToolAvailabilityVersionPolicy) &&
        !nodePlacement
      ) {
        const executableIdentity = await resolveCliExecutableIdentity({
          command: backend.command,
          cwd,
          env,
          runtimeArtifact: backendResolved.runtimeArtifact,
        });
        if (!executableIdentity) {
          throw exactToolAvailabilityError({
            code: "runtime-unavailable",
            isolatedCompletion:
              params.isolatedCompletion === true &&
              exactToolAvailabilityVersionPolicy !== undefined,
            message: `CLI backend ${backendResolved.id} executable cannot be bound to one durable absolute owner`,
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
              message: `CLI backend ${backendResolved.id} requires a supported package version for exact per-run tool availability${minimumVersion ? ` (requires >=${minimumVersion}` : " (unsupported release line"}${packageVersion ? `; found ${packageVersion})` : ")"}`,
            });
          }
        }
        executionCommand = executableIdentity.invocation.command;
        executionArgv0 = executableIdentity.invocation.argv0;
        executionLeadingArgv = executableIdentity.invocation.leadingArgv;
        context.runtimeArtifactFingerprint = fingerprintCliRuntimeArtifact({
          provider: params.provider,
          backendId: backendResolved.id,
          executableIdentity,
        });
        if (params.onSuccessfulAuthBinding && !context.authBindingFingerprint) {
          context.runtimeOwnerFingerprint = await resolveCliRuntimeOwnerFingerprint({
            provider: params.provider,
            config: params.config ?? context.contextEngineConfig,
            agentDir: context.agentDir,
            agentId: params.agentId,
            runtimeOwnerId: backendResolved.id,
            authProfileId: context.effectiveAuthProfileId,
            skipLocalCredential: context.authBindingSkipsLocalCredential,
            runtimeArtifactFingerprint: context.runtimeArtifactFingerprint,
          });
        }
      }
      const prepareUserSettingsAttempt = context.preparedBackend.prepareUserSettingsAttempt;
      const restricted = params.cliToolAvailability !== undefined;
      if (
        prepareUserSettingsAttempt &&
        !nodePlacement &&
        (restricted || params.isolatedCompletion !== true)
      ) {
        const userSettingsAttempt = await prepareUserSettingsAttempt({
          backendPreparedEnv: context.preparedBackend.backendPreparedEnv,
          restricted,
          resolvePackageVersion: async () => {
            const identity = await resolveCliExecutableIdentity({
              command: backend.command,
              cwd,
              env,
              runtimeArtifact: backendResolved.runtimeArtifact,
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
      if (!nodePlacement && backendResolved.validateExecution) {
        const invocation = resolveCliExecutionInvocation({ command: executionCommand, cwd, env });
        executionCommand = invocation.command;
        executionLeadingArgv = [...invocation.leadingArgv, ...executionLeadingArgv];
        assertAdmitted();
        try {
          await backendResolved.validateExecution({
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
      const resolveBaseArgs = () => {
        const resolvedExecutionArgs = backendResolved.resolveExecutionArgs?.({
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
          backendResolved.toolAvailabilityEnforcement === "execution-args" &&
          !resolvedExecutionArgs
        ) {
          throw new Error(
            `CLI backend ${backendResolved.id} did not enforce exact per-run tool availability`,
          );
        }
        return resolvedExecutionArgs ?? baseArgsWithSkills;
      };
      let liveBaseArgs: readonly string[] | undefined;
      const resolveExecutionArgs = (inputArgs: readonly string[] = encodedInput?.args ?? []) => {
        const args = encodeLiveInput ? (liveBaseArgs ??= resolveBaseArgs()) : resolveBaseArgs();
        const cliArgs = buildCliArgs({
          backend: invocationBackend,
          baseArgs: [...(nodePlacement ? stripGatewayLocalClaudeArgs(args) : args), ...inputArgs],
          modelId: context.normalizedModel,
          sessionId: resolvedSessionId,
          systemPrompt: localProcess ? systemPromptArg : undefined,
          systemPromptFilePath: systemPromptFile?.filePath,
          imagePaths: imagePayload.imagePaths,
          promptArg: argsPrompt,
          useResume,
          forkResume: params.forkCliSessionOnResume,
          resumeAt: params.cliSessionResumeAt,
          sendSystemPromptOnResume: resendSystemPromptForSoftResume,
        });
        return inputSession ? [...inputSession.args(cliArgs)] : cliArgs;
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
      const handoffRecord =
        !cliSessionIdToUse && context.openClawHistoryPrompt !== undefined
          ? context.contextHandoff
          : undefined;
      runOutput = await executeCliProcess({
        ...(handoffRecord && {
          onPromptSubmitted: () =>
            emitContextHandoff({
              runId: params.runId,
              sessionKey: params.sessionKey,
              provider: params.provider,
              model: context.modelId,
              record: handoffRecord,
            }),
        }),
        context,
        backend,
        events,
        toolTracking,
        diagnostics,
        nodePlacement,
        nodeSystemPrompt: nodePlacement ? (sendSystemPrompt ?? undefined) : undefined,
        nodeEnv,
        nodeClearEnv,
        liveSessionStart,
        initialGatewayCaptureKey,
        useResume,
        cliSessionIdToUse,
        resolvedSessionId,
        executionCommand,
        executionArgv0,
        executionLeadingArgv,
        resolveExecutionArgs,
        encodeLiveInput,
        env,
        prompt,
        images: inputImages,
        ...(promptContext ? { promptContext } : {}),
        argsPrompt,
        stdin,
        ...(inputSession ? { inputSession } : {}),
        noOutputTimeoutMs,
        outputMode,
        logOutputText,
        cliTurnStartedAt,
        observeForkSuccessor,
        onNativeReplySession: (id) => {
          replySessionId = id;
        },
        options,
      });
    } catch (error) {
      recordRunError(error);
    } finally {
      // Output can reach a resumed session before its stream fails. Keep that
      // prefix, but never replace one for a rejected launch or a fork parent.
      if (
        !nodePlacement &&
        sendSystemPrompt &&
        !params.controlOperation &&
        (runOutput || replySessionId || events.hasObservedCliActivity())
      ) {
        const outputSessionId = runOutput?.sessionId ?? replySessionId;
        const sessionId = forkResumeClaimed
          ? (forkSuccessorSessionId ?? resolveForkSuccessor(outputSessionId))
          : (outputSessionId ?? resolvedSessionId);
        if (sessionId) {
          rememberNativeSessionSystemPrompt(backendResolved.id, sessionId, sendSystemPrompt);
        }
      }
      await toolTracking.finishDeliveryTracking({
        useManagedClaudeLiveSession: liveSessionStart !== undefined,
        recordRunError,
      });
      toolTracking.finalizeCapture(events.finalizeParsedTools);
      await runCliCleanup(params, "cli-mcp-capture", async () => {
        await cleanupMcpCaptureAttempt?.();
      }).catch(recordRunError);
    }
    const toolSummary = events.getToolSummary();
    if (runFailed) {
      const refused = readCliStreamRefusalOutput(runError);
      if (refused) {
        const { acceptedSessionSpawns } = toolTracking.withExecutionEvidence(refused);
        recordCliStreamRefusalToolEffects(runError, {
          toolSummary,
          ...(acceptedSessionSpawns ? { acceptedSessionSpawns } : {}),
        });
      }
      const timeoutError = findCliTimeoutError(runError);
      if (timeoutError && toolSummary.calls > 0) {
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
      toolSummary,
      ...(nativeCompaction ? { nativeCompaction } : {}),
    });
  };
  try {
    completedOutput = await enqueueCommandInLane(
      `cli:${queueKey}`,
      () => {
        const runQueuedAttempt = async () => {
          params.assertCurrent?.();
          assertAdmitted();
          if (params.lifecycleGeneration) {
            assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration);
          }
          // Compaction may be queued behind a turn that replaces the prefix.
          const systemPromptArg = resolveSystemPromptUsage({
            backend,
            isNewSession: isNew || resendSystemPromptForSoftResume,
            systemPrompt:
              // The cached prefix belongs to a local process. A paired session may share its ID.
              (!nodePlacement &&
                params.controlOperation === "compact" &&
                resolvedSessionId &&
                recallNativeSessionSystemPrompt(backendResolved.id, resolvedSessionId)) ||
              context.systemPrompt,
          });
          if (params.controlOperation === "compact") {
            await restartCliLiveSession(context);
          }
          if (params.forkCliSessionOnResume && useResume) {
            const hiddenFork = params.controlOperation === "fork";
            if (!hiddenFork && !params.persistCliSessionForkSuccessor) {
              throw new Error("CLI session fork successor persistence is unavailable");
            }
            forkResumeClaimed = hiddenFork || (await params.claimCliSessionFork?.()) === true;
            if (!forkResumeClaimed) {
              throw new Error("CLI session fork marker is no longer available");
            }
            await restartCliLiveSession(context);
            if (preparedResume && context.forkReplay && resolvedSessionId) {
              openingFork = {
                ...context.forkReplay,
                sourceSessionId: resolvedSessionId,
                userEntryIds: sentForkHandoff ? context.forkReplay.userEntryIds : new Set(),
              };
            }
          }
          if (openingFork || sentImages) {
            openingCliForks.set(run, { opening: openingFork, sentImages });
          }
          return await executeAttempt(systemPromptArg);
        };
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
    await takeForkSuccessorPersistence();
    if (forkResumeClaimed && !forkSuccessorSessionId) {
      throw new Error("forked CLI session did not report a successor session id");
    }
  } catch (error) {
    executionError = error;
    diagnostics?.emitError(error);
    let failure = error;
    try {
      await takeForkSuccessorPersistence();
    } catch (persistenceError) {
      failure = new AggregateError(
        [error, persistenceError],
        "CLI turn failed and its fork successor could not be persisted",
        { cause: error },
      );
    }
    const delivery = completedOutput ?? getCliMessagingDeliveryEvidence(error);
    throw delivery ? attachCliMessagingDeliveryEvidence(failure, delivery) : failure;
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
  diagnostics?.emitCompleted(completedOutput);
  if (context.trajectoryRecorder) {
    recordCliModelCompleted(context.trajectoryRecorder, completedOutput);
  }
  return completedOutput;
}
