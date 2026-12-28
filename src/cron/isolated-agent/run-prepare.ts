import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { tryResolveAmbientOwnerAgentId } from "../../agents/agent-scope.js";
import type { LiveSessionModelSelection } from "../../agents/live-model-switch.js";
import { findModelInCatalog } from "../../agents/model-catalog-lookup.js";
import { scopePreparedModelRuntimeLease } from "../../agents/prepared-model-runtime-generation-scope.js";
import {
  acquireAgentRunPreparedModelRuntime,
  loadPublishedGatewayReplyDispatchRuntime,
  type PreparedModelRuntimeLease,
} from "../../agents/prepared-model-runtime.js";
import { resolveSessionStableReplyMode } from "../../auto-reply/reply/session-stable-reply-mode.js";
import { selectLiveRuntimeConfig } from "../../config/runtime-snapshot.js";
import { resolveSessionModelOverrideSource } from "../../config/sessions/model-override-provenance.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { refuseMissingCronPinnedAccount } from "../../gateway/operator-refusal.js";
import { resolveCreatorSandbox } from "../../gateway/operator-role-policy.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import {
  AGENT_HARNESS_SESSION_ID_LOCKED_MESSAGE,
  AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE,
  isAgentHarnessSessionKey,
} from "../../sessions/agent-harness-session-key.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";
import { settleCurrentReadPreparations } from "../../shared/current-read-authority.js";
import { resolveCronSkillsSnapshot } from "../../skills/runtime/cron-snapshot.js";
import {
  waitForAgentDatabaseWriteAdmission,
  waitForAgentInputAdmission,
} from "../../state/agent-database-preparation-context.js";
import { resolveCronJobEffectiveAgentId } from "../agent-id.js";
import { resolveCronCreatorActor } from "../creator-actor.js";
import { cronExecutionActor } from "../human-owner.js";
import {
  isMissingCronPinnedProfile,
  resolveCronLegacyPinnedProfileId,
  resolveCronSubscriptionPin,
} from "../inference-binding.js";
import { transferredCronAuthContext } from "../owner-transfer-account.js";
import { CronSessionLifecycleClaimError } from "../run-authority.js";
import { createCronRunDiagnosticsFromError } from "../run-diagnostics.js";
import type { CronWorkspaceLease } from "../run-workspace.js";
import { resolveCronScheduledToolPolicy } from "../scheduled-tool-policy.js";
import { resolveCronRunToolsAllow } from "../tools-allow.js";
import {
  resolveCronModelSelection,
  resolveCronModelSelectionOwner,
  resolveCronThinkingSelection,
} from "./model-selection.js";
import { prepareCronAutomationPrompt } from "./run-automation-context.js";
import { resolveCronCommandPromptPreflight } from "./run-command-preflight.js";
import { resolveCronAgentConfig } from "./run-config.js";
import {
  createCronToolsAllowPreflightDiagnostics,
  resolveCronDeliveryContext,
} from "./run-delivery-trace.js";
import { resolveCronPreflight } from "./run-fallback-policy.js";
import {
  resolveCronAuthSelection,
  createCronSessionRowWriter,
  retireRolledCronSessionMcpRuntime,
  type RunCronAgentTurnParams,
  type WithRunSession,
} from "./run-prepare-runtime.js";
import {
  beginCronPreparationEffect,
  createCronRunContinuationSession,
  createPersistCronSessionEntry,
  setCronSessionRuntimeModel,
  setCronSessionAgentHarnessId,
  type MutableCronSession,
} from "./run-session-state.js";
import { resolveCronRunTimeoutOverrideMs } from "./run-timeout.js";
import { prepareCronSessionWorkspace } from "./run-workspace.js";
import {
  logWarn,
  normalizeAgentId,
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentTimeoutMs,
  resolveAgentWorkspaceDir,
  resolveEffectiveAgentRuntime,
  resolveCronStyleNow,
  resolveHookExternalContentSource,
  resolveSessionRuntimeOverrideForProvider,
  resolveThinkingSelection,
} from "./run.runtime.js";
import { resolveCronRunSessionKeys } from "./session-key.js";
import { prepareCronSession } from "./session.js";

type CronRunPreparation = Extract<
  Awaited<ReturnType<typeof resolveCronRunPreparation>>,
  { ok: true }
>;

export type PreparedCronRunContext = Extract<
  Awaited<ReturnType<CronRunPreparation["prepare"]>>,
  { ok: true }
>["context"];

type CronRunPreparationParams = {
  input: RunCronAgentTurnParams;
  isFastTestEnv: boolean;
  onLifecycleInterrupt: (reason?: unknown) => void;
};

export async function resolveCronRunPreparation(params: CronRunPreparationParams) {
  let { input } = params;
  input.assertCurrent?.();
  const commandPromptPreflight = resolveCronCommandPromptPreflight(input.job);
  if (commandPromptPreflight) {
    return { ok: false as const, result: commandPromptPreflight };
  }
  const requestedRuntimeCfg = selectLiveRuntimeConfig(input.cfg);
  const requestedAgentId = input.agentId?.trim() || input.job.agentId?.trim();
  const normalizedRequested = requestedAgentId ? normalizeAgentId(requestedAgentId) : undefined;
  const requiredAgentId =
    normalizedRequested ?? parseAgentSessionKey(input.job.sessionKey ?? input.sessionKey)?.agentId;
  const initialAgentId = resolveCronJobEffectiveAgentId(
    { agentId: requiredAgentId },
    tryResolveAmbientOwnerAgentId(requestedRuntimeCfg),
  );
  await waitForAgentDatabaseWriteAdmission(initialAgentId, {
    signal: input.abortSignal ?? input.signal,
  });
  await using runtimeResources = new AsyncDisposableStack();
  let runtimeLease: ReturnType<typeof scopePreparedModelRuntimeLease> | undefined;
  const publishedRuntime = await loadPublishedGatewayReplyDispatchRuntime({
    agentId: initialAgentId,
    demand: "scheduled",
    abortSignal: input.abortSignal ?? input.signal,
    onRuntimeLease: (lease) => {
      runtimeLease = runtimeResources.use(scopePreparedModelRuntimeLease(lease));
    },
  });
  const modelOwner = await resolveCronModelSelectionOwner({
    cfg: requestedRuntimeCfg,
    publishedRuntime,
    ...(requiredAgentId
      ? {
          agentId: initialAgentId,
          requiredAgentId,
          agentDir: resolveAgentDir(requestedRuntimeCfg, initialAgentId),
          workspaceDir: resolveAgentWorkspaceDir(requestedRuntimeCfg, initialAgentId),
        }
      : {}),
  });
  const { agentId, agentDir } = modelOwner;
  const agentConfigOverride = requiredAgentId
    ? resolveAgentConfig(modelOwner.config, agentId)
    : undefined;
  const { runtimeConfig: runtimeCfg, agentDefaults: agentCfg } = resolveCronAgentConfig({
    config: modelOwner.config,
    agentConfigOverride,
  });
  const {
    baseSessionKey,
    usesDetachedRunSession,
    agentSessionKey,
    sourceSessionKey,
    permissionSourceSessionKey,
    depthSourceSessionKey,
  } = resolveCronRunSessionKeys({
    job: input.job,
    sessionKey: input.sessionKey,
    agentId,
    cfg: runtimeCfg,
  });
  await waitForAgentInputAdmission(agentId, {
    cfg: runtimeCfg,
    sessionKey: agentSessionKey,
    signal: input.abortSignal ?? input.signal,
  });
  const payloadHookExternalContentSource =
    input.job.payload.kind === "agentTurn" ? input.job.payload.externalContentSource : undefined;
  const hookExternalContentSource =
    payloadHookExternalContentSource ?? resolveHookExternalContentSource(baseSessionKey);

  const isGmailHook = hookExternalContentSource === "gmail";
  return {
    ok: true as const,
    resources: runtimeResources.move(),
    runtimeLease,
    admission: {
      agentId,
      storePath: resolveSessionStorePathCore(runtimeCfg.session?.store, { agentId }),
      sessionKey: agentSessionKey,
      signal: input.abortSignal ?? input.signal,
      onInterrupt: params.onLifecycleInterrupt,
      onLaneWait: input.onLaneWait,
    },
    prepare: prepareAdmittedSession,
  };

  async function prepareAdmittedSession(
    signal: AbortSignal,
    admitOperator: (
      wait?: () => Promise<void>,
    ) => Promise<AdmittedRunOperatorAuthority | undefined>,
  ) {
    input = { ...input, abortSignal: signal };
    let operatorAuthority = await admitOperator();
    const now = Date.now();
    const usesExactRunSession = usesDetachedRunSession || baseSessionKey.startsWith("cron:");
    const retry = input.job.state?.restartRetryConsumed;
    const cronSession: MutableCronSession = await prepareCronSession({
      cfg: runtimeCfg,
      sessionKey: agentSessionKey,
      sourceSessionKey,
      permissionSourceSessionKey,
      depthSourceSessionKey,
      skillLibrarySelections: input.job.skillLibrarySelections,
      agentId,
      nowMs: now,
      forceNew: usesDetachedRunSession,
      resumeSessionId:
        usesDetachedRunSession && input.trigger === "cron" && !input.manualRun
          ? (input.job.state?.restartResume?.sessionId ??
            (retry !== true ? retry?.sessionId : undefined))
          : undefined,
      requireResume: input.job.state?.restartResume !== undefined,
      exactRunSession: usesExactRunSession,
      hookExternalContentSource,
    });
    const sourceEntry = sourceSessionKey ? cronSession.store[sourceSessionKey] : undefined;
    const sourceSessionGeneration = input.job.sourceConversation
      ? { sessionId: input.job.sourceConversation.sessionId, lifecycleRevision: undefined }
      : sourceEntry && {
          sessionId: sourceEntry.sessionId,
          lifecycleRevision: sourceEntry.lifecycleRevision,
        };
    const reservedKey = isAgentHarnessSessionKey(agentSessionKey);
    if (cronSession.initialSessionEntry?.modelSelectionLocked === true) {
      throw new Error(
        reservedKey
          ? AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE
          : AGENT_HARNESS_SESSION_ID_LOCKED_MESSAGE,
      );
    }
    if (reservedKey && !cronSession.initialSessionEntry) {
      throw new Error(AGENT_HARNESS_SESSION_KEY_RESERVED_MESSAGE);
    }
    const runSessionId = cronSession.sessionEntry.sessionId;
    const currentRunSessionId = () => cronSession.sessionEntry.sessionId ?? runSessionId;
    const runSessionKey = usesExactRunSession
      ? (cronSession.resumeKey ?? `${agentSessionKey}:run:${runSessionId}`)
      : agentSessionKey;
    const sessionPreparationEffect = await beginCronPreparationEffect({
      agentId,
      cronSession,
      agentSessionKey,
      runSessionKey,
      usesDetachedRunSession,
      signal: input.abortSignal ?? input.signal,
      onInterrupt: params.onLifecycleInterrupt,
    });

    let preparedModelRuntimeLease: PreparedModelRuntimeLease | undefined;
    let workspaceLease: CronWorkspaceLease | undefined;
    let workspaceLeaseTransferred = false;
    try {
      const withRunSession: WithRunSession = (result) => ({
        ...result,
        sessionId: currentRunSessionId(),
        sessionKey: runSessionKey,
      });
      if (!cronSession.sessionEntry.label?.trim() && baseSessionKey.startsWith("cron:")) {
        const labelSuffix =
          typeof input.job.name === "string" && input.job.name.trim()
            ? input.job.name.trim()
            : input.job.id;
        cronSession.sessionEntry.label = `Automation: ${labelSuffix}`;
      }

      const resolvedModelSelection = await resolveCronModelSelection({
        cfg: runtimeCfg,
        owner: modelOwner,
        agentConfigOverride,
        sessionEntry: cronSession.sessionEntry,
        payloadModel: input.job.payload.kind === "agentTurn" ? input.job.payload.model : undefined,
        isGmailHook,
        agentId,
        agentDir,
        workspaceDir: modelOwner.workspaceDir,
      });
      if (!resolvedModelSelection.ok) {
        return {
          ok: false as const,
          result: withRunSession({
            status: "error",
            error: resolvedModelSelection.error,
            diagnostics: createCronRunDiagnosticsFromError(
              "cron-preflight",
              resolvedModelSelection.error,
            ),
          }),
        };
      }
      const cfgWithAgentDefaults = resolvedModelSelection.cfgWithAgentDefaults;
      const { useSubagentFallbacks, inheritDefaultFallbacksForAgentStringModel } =
        resolvedModelSelection;
      const sessionModelOverrideSource =
        resolvedModelSelection.modelSource === "session"
          ? (resolveSessionModelOverrideSource(cronSession.sessionEntry) ?? undefined)
          : undefined;

      const preflight = await resolveCronPreflight({
        manualRun: input.manualRun,
        cfg: cfgWithAgentDefaults,
        job: input.job,
        agentId: modelOwner.agentId,
        provider: resolvedModelSelection.provider,
        model: resolvedModelSelection.model,
        useSubagentFallbacks,
        inheritDefaultFallbacksForAgentStringModel,
        sessionModelOverrideSource,
      });
      if (!preflight.ok) {
        logWarn(`[cron:${input.job.id}] ${preflight.reason}`);
        return {
          ok: false as const,
          result: withRunSession({
            status: "skipped",
            error: preflight.reason,
            diagnostics: createCronRunDiagnosticsFromError("model-preflight", preflight.reason, {
              severity: "warn",
            }),
            provider: resolvedModelSelection.provider,
            model: resolvedModelSelection.model,
          }),
        };
      }
      const { provider, model, modelFallbacksOverride, runtimePluginCandidates } = preflight;
      const providerRunSlot = input.providerRunSlot;
      if (providerRunSlot?.tryStart(provider) === false) {
        operatorAuthority = await admitOperator(async () => {
          await providerRunSlot.wait(provider, signal);
          input.assertCurrent?.();
        });
      }
      const creatorSandbox = operatorAuthority
        ? operatorAuthority.rolePolicy?.sandboxRequired
          ? "required"
          : undefined
        : resolveCreatorSandbox(runtimeCfg, {
            actor: await resolveCronCreatorActor(
              runtimeCfg,
              input.job,
              cronExecutionActor(input.job),
            ),
          });
      const sandbox = creatorSandbox ?? input.occurrence.childParent?.sandbox;
      const selectedWorkspace = await prepareCronSessionWorkspace({
        cfg: runtimeCfg,
        agentId,
        input,
        agentCfg,
        sessionKey: agentSessionKey,
        runSessionKey,
        cronSession,
        defaultWorkspaceDir: modelOwner.workspaceDir,
        sessionPreparationEffect,
        isFastTestEnv: params.isFastTestEnv,
        childParent: input.occurrence.childParent,
        admitRequester: () => input.occurrence.admitRequester({ agentId, operatorAuthority }),
      });
      workspaceLease = selectedWorkspace.lease;
      const workspaceDir = selectedWorkspace.workspaceDir;
      const persistCronSessionRow = createCronSessionRowWriter({
        agentId,
        agentSessionKey,
        assertCurrent: input.assertCurrent,
      });
      const persistSessionEntry = createPersistCronSessionEntry({
        cronSession,
        agentSessionKey,
        createdActor: cronExecutionActor(input.job),
        sandbox,
        workspaceDir,
        persistSessionEntry: persistCronSessionRow,
      });
      const effectiveAgentRuntime = resolveEffectiveAgentRuntime({
        cfg: cfgWithAgentDefaults,
        provider,
        modelId: model,
        agentId: modelOwner.agentId,
        sessionKey: agentSessionKey,
        sessionEntry: cronSession.sessionEntry,
      });
      const thinkingSelection = await resolveCronThinkingSelection({
        cfg: cfgWithAgentDefaults,
        owner: modelOwner,
        provider,
        model,
        agentRuntime: effectiveAgentRuntime,
        jobThinking:
          input.job.payload.kind === "agentTurn" ? input.job.payload.thinking : undefined,
        hookThinking: isGmailHook ? runtimeCfg.hooks?.gmail?.thinking : undefined,
        sessionThinking: cronSession.sessionEntry.thinkingLevel,
      });
      const {
        requestedLevel: requestedThinkLevel,
        level: fallbackThinkLevel,
        supported: thinkingLevelSupported,
      } = resolveThinkingSelection({
        cfg: cfgWithAgentDefaults,
        agentId: modelOwner.agentId,
        provider,
        model,
        level: thinkingSelection.requestedThinkLevel,
        catalog: thinkingSelection.catalog,
        agentRuntime: effectiveAgentRuntime,
      });
      if (!thinkingLevelSupported && fallbackThinkLevel !== requestedThinkLevel) {
        logWarn(
          `[cron:${input.job.id}] Thinking level "${requestedThinkLevel}" is not supported for ${provider}/${model}; using "${fallbackThinkLevel}" for this candidate.`,
        );
      }

      preparedModelRuntimeLease = await acquireAgentRunPreparedModelRuntime(
        {
          config: modelOwner.config,
          agentId,
          agentDir,
          workspaceDir,
          allowGatewaySubagentBinding: true,
          runtimePluginSelections: runtimePluginCandidates.map((candidate) => {
            const runtime = resolveSessionRuntimeOverrideForProvider({
              provider: candidate.provider,
              entry: cronSession.sessionEntry,
              cfg: cfgWithAgentDefaults,
            });
            return runtime
              ? { provider: candidate.provider, modelId: candidate.model, runtime, agentId }
              : { provider: candidate.provider, modelId: candidate.model, agentId };
          }),
        },
        {
          catalogMode: "static",
          ...(publishedRuntime
            ? { pluginGeneration: publishedRuntime.pluginGeneration }
            : { pluginMetadataSnapshot: modelOwner.metadataSnapshot }),
          abortSignal: input.abortSignal ?? input.signal,
        },
      );
      const admittedRuntimeLease = preparedModelRuntimeLease;
      return await admittedRuntimeLease.run(async () => {
        const admittedConfig = admittedRuntimeLease.snapshot.config;

        const explicitTimeoutSeconds =
          input.job.payload.kind === "agentTurn" ? input.job.payload.timeoutSeconds : undefined;
        const remainingTimeoutMs = input.job.state?.restartResume?.remainingTimeoutMs;
        const configuredTimeoutMs = resolveAgentTimeoutMs({
          cfg: cfgWithAgentDefaults,
          overrideSeconds: explicitTimeoutSeconds,
        });
        const timeoutMs =
          remainingTimeoutMs === undefined
            ? configuredTimeoutMs
            : Math.min(configuredTimeoutMs, remainingTimeoutMs);
        const runTimeoutOverrideMs =
          remainingTimeoutMs === undefined
            ? resolveCronRunTimeoutOverrideMs(explicitTimeoutSeconds)
            : timeoutMs;
        const agentPayload =
          input.job.payload.kind === "agentTurn"
            ? { ...input.job.payload, toolsAllow: resolveCronRunToolsAllow(input.job) }
            : null;
        const configuredProvider = admittedConfig.models?.providers?.[provider];
        const catalogModel = findModelInCatalog(thinkingSelection.catalog, provider, model);
        const configuredModel = configuredProvider?.models?.find(
          (candidate) => candidate.id === model,
        );
        const modelApi = catalogModel?.api ?? configuredModel?.api ?? configuredProvider?.api;
        const [
          preflightDiagnostics,
          {
            deliveryPlan,
            deliveryRequested,
            resolvedDelivery,
            sourceDelivery,
            deliverySystemPrompt,
            messageToolFormatPrompt,
          },
        ] = await settleCurrentReadPreparations([
          createCronToolsAllowPreflightDiagnostics({
            cfg: admittedConfig,
            jobId: input.job.id,
            provider,
            model,
            modelApi,
            modelSupportsTools:
              catalogModel?.compat?.supportsTools ?? configuredModel?.compat?.supportsTools,
            modelBaseUrl:
              catalogModel?.baseUrl ?? configuredModel?.baseUrl ?? configuredProvider?.baseUrl,
            modelParams: catalogModel?.params ?? configuredModel?.params,
            agentId: modelOwner.agentId,
            agentDir: modelOwner.agentDir,

            sessionKey: agentSessionKey,
            agentPayload,
          }),
          resolveCronDeliveryContext({
            cfg: admittedConfig,
            job: input.job,
            agentId,
          }),
        ] as const);
        const cliSessionBindingFacts = {
          extraSystemPromptStatic: deliverySystemPrompt,
          sourceReplyDeliveryMode: usesExactRunSession
            ? sourceDelivery.sourceReplyDeliveryMode
            : await resolveSessionStableReplyMode({
                cfg: admittedConfig,
                metadataSnapshot: admittedRuntimeLease.snapshot.metadataSnapshot,
                ctx: { CommandAuthorized: false },
                sessionEntry: cronSession.sessionEntry,
                sessionAgentId: agentId,
                sessionKey: runSessionKey,
              }),
          requireExplicitMessageTarget: usesExactRunSession
            ? sourceDelivery.messageTool.requireExplicitTarget
            : undefined,
        };

        const { formattedTime, timeLine } = resolveCronStyleNow(runtimeCfg, now);
        const assertPreparationCurrent = () => {
          input.assertCurrent?.();
          (input.abortSignal ?? input.signal)?.throwIfAborted();
          if (!sessionPreparationEffect.isActive()) {
            throw new CronSessionLifecycleClaimError(agentSessionKey);
          }
        };
        const { sourcePromptPrefix, isExternalHook, commandBody } =
          await prepareCronAutomationPrompt({
            cfg: admittedConfig,
            job: input.job,
            agentId,
            runSessionKey,
            message: input.message,
            sourceSessionKey,
            sourceEntry,
            storePath: cronSession.storePath,
            cronStorePath: input.cronStorePath,
            assertCurrent: assertPreparationCurrent,
            signal: input.abortSignal ?? input.signal,
            baseSessionKey,
            hookExternalContentSource,
            formattedTime,
            timeLine,
          });

        const skillsSnapshot = await resolveCronSkillsSnapshot({
          workspaceDir: modelOwner.workspaceDir,
          executionWorkspaceDir: selectedWorkspace.executionWorkspaceDir,
          executionWorkspaceFileHost: selectedWorkspace.executionWorkspaceFileHost,
          config: admittedConfig,
          agentId,
          existingSnapshot: cronSession.sessionEntry.skillsSnapshot,
          librarySelections: cronSession.sessionEntry.skillLibrarySelections,
          isFastTestEnv: params.isFastTestEnv,
        });
        if (!params.isFastTestEnv && skillsSnapshot !== cronSession.sessionEntry.skillsSnapshot) {
          cronSession.sessionEntry = {
            ...cronSession.sessionEntry,
            skillsSnapshot,
          };
        }

        setCronSessionRuntimeModel({ entry: cronSession.sessionEntry, provider, model });
        setCronSessionAgentHarnessId({
          entry: cronSession.sessionEntry,
          agentHarnessId: effectiveAgentRuntime,
        });
        cronSession.sessionEntry.systemSent = true;
        let preRunSessionPersisted = false;
        try {
          await persistSessionEntry(
            undefined,
            cronSession.sessionEntry,
            usesExactRunSession ? undefined : cronSession,
          );
          preRunSessionPersisted = true;
        } catch (err) {
          if (err instanceof CronSessionLifecycleClaimError) {
            throw err;
          }
          logWarn(`[cron:${input.job.id}] Failed to persist pre-run session entry: ${String(err)}`);
          if (sandbox === "required" || cronSession.sessionEntry.sandbox === "required") {
            throw err;
          }
        }
        await retireRolledCronSessionMcpRuntime({
          job: input.job,
          cronSession,
        });
        const selectedProfileId =
          provider === resolvedModelSelection.provider
            ? resolvedModelSelection.configuredProfileId
            : undefined;
        const subscriptionPin = resolveCronSubscriptionPin(input.job, provider, selectedProfileId);
        const jobProfileId =
          preflight.configuredFallbackProfileId ??
          (resolvedModelSelection.modelSource === "payload" ? selectedProfileId : undefined) ??
          subscriptionPin;
        const legacyProfileId = jobProfileId
          ? undefined
          : resolveCronLegacyPinnedProfileId(input.job, provider);
        const selectAuth = (configuredProfileId: string | undefined) =>
          resolveCronAuthSelection({
            agentId,
            cfg: admittedConfig,
            provider,
            modelId: model,
            agentRuntime: effectiveAgentRuntime,
            ...(configuredProfileId ? { configuredProfileId } : {}),
            agentDir,
            cronSession: resolveCronSubscriptionPin(input.job, provider) ? undefined : cronSession,
            sessionKey: agentSessionKey,
            isNewSession: cronSession.isNewSession && input.job.sessionTarget !== "isolated",
            transferAuth: transferredCronAuthContext(
              input.job,
              operatorAuthority,
              cronSession.sessionEntry,
              agentSessionKey,
              configuredProfileId,
            ),
          });
        const authSelection = input.job.runtimeAuthority
          ? undefined
          : await selectAuth(jobProfileId ?? legacyProfileId ?? selectedProfileId).catch(
              (error: unknown) => {
                const canRetry = preflight.configuredFallbackProfileId
                  ? preflight.modelFallbacksOverride?.length
                  : input.job.inferenceBinding?.source === "auto" &&
                    jobProfileId === subscriptionPin;
                if (canRetry && jobProfileId && isMissingCronPinnedProfile(error, jobProfileId)) {
                  return {
                    profileId: jobProfileId,
                    source: "user" as const,
                    routeRequirement: undefined,
                  };
                }
                if (isMissingCronPinnedProfile(error, legacyProfileId)) {
                  logWarn(
                    `[cron:${input.job.id}] Recorded inference account ${legacyProfileId} no longer exists; selecting the account like a chat turn.`,
                  );
                  return selectAuth(selectedProfileId);
                }
                throw isMissingCronPinnedProfile(error, jobProfileId)
                  ? refuseMissingCronPinnedAccount(error)
                  : error;
              },
            );
        const authProfileId = authSelection?.profileId;
        const liveSelection: LiveSessionModelSelection & { configuredProfileId?: string } = {
          provider,
          model,
          agentRuntimeOverride: resolveSessionRuntimeOverrideForProvider({
            provider,
            entry: cronSession.sessionEntry,
            cfg: admittedConfig,
          }),
          authProfileId,
          configuredProfileId: preflight.configuredFallbackProfileId ?? selectedProfileId,
          authProfileIdSource: authSelection?.source,
        };
        const runContinuationSession = usesExactRunSession
          ? createCronRunContinuationSession({
              cronSession,
              runSessionKey,
              createdActor: cronExecutionActor(input.job),
              sandbox,
              thinkingLevel: requestedThinkLevel,
              toolsAllow: agentPayload?.toolsAllow,
              toolsAllowIsDefault: agentPayload?.toolsAllowIsDefault,
              scheduledToolPolicy: resolveCronScheduledToolPolicy({
                toolsAllow: agentPayload?.toolsAllow,
                scheduledToolPolicy: input.job.scheduledToolPolicy,
                owner: input.job.owner,
              }),
              scheduledToolCallerOrigin: input.job.toolsAllowProvenance?.callerOrigin,
              toolsAllowExecTarget: input.job.toolsAllowExecTarget,
              toolsAllowExecTargetRequirement: input.job.toolsAllowExecTargetRequirement,
              cliSessionBindingFacts,
            })
          : undefined;
        await runContinuationSession?.initialize();

        workspaceLeaseTransferred = true;
        return {
          ok: true as const,
          context: {
            input,
            operatorAuthority,
            cfgWithAgentDefaults: admittedConfig,
            agentId,
            agentCfg,
            agentDir,
            agentSessionKey,
            sourceSessionKey: input.job.sourceConversation?.sessionKey ?? sourceSessionKey,
            sourceSessionGeneration,
            runSessionId,
            currentRunSessionId,
            runSessionKey,
            usesDetachedRunSession,
            workspaceDir,
            cwd: selectedWorkspace.cwd,
            workspaceLease,
            commandBody,
            workspaceNotice: selectedWorkspace.notice,
            inputProvenance:
              agentPayload && !isExternalHook
                ? ({
                    kind: "internal_system",
                    sourceTool: "cron",
                    sourcePromptPrefix,
                    jobId: input.job.id,
                    runId: runSessionId,
                    sourceSessionKey: runSessionKey,
                  } satisfies InputProvenance)
                : undefined,
            cronSession,
            sessionPreparationEffect,
            persistSessionEntry,
            preRunSessionPersisted,
            runContinuationSession,
            withRunSession,
            agentPayload,
            deliveryPlan,
            resolvedDelivery,
            deliveryRequested,
            deliverySystemPrompt,
            messageToolFormatPrompt,
            sourceDelivery,
            cliSessionBindingFacts,
            suppressExecNotifyOnExit: deliveryPlan.mode === "none",
            skillsSnapshot,
            liveSelection,
            useSubagentFallbacks,
            inheritDefaultFallbacksForAgentStringModel,
            sessionModelOverrideSource,
            modelFallbacksOverride,
            thinkingSelection,
            timeoutMs,
            preflightDiagnostics,
            runTimeoutOverrideMs,
            preparedModelRuntimeLease: admittedRuntimeLease,
          },
        };
      });
    } catch (error) {
      await using _ = preparedModelRuntimeLease;
      throw error;
    } finally {
      if (!workspaceLeaseTransferred) {
        sessionPreparationEffect.release();
        await workspaceLease?.release();
      }
    }
  }
}
