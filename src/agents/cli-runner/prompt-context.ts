import {
  ensureSystemPromptCacheBoundary,
  splitSystemPromptRelocatableBoundary,
} from "@openclaw/ai/internal/shared";
import {
  buildHarnessVisibleReplyGuidance,
  buildPrivateExecReplyGuidance,
} from "../../auto-reply/source-reply-delivery-mode.js";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import {
  buildActiveNodeContextText,
  prepareActiveNodeContext,
} from "../../infra/active-node-context.js";
import { labelRuntimeContextText } from "../../llm/types.js";
import type { CliBackendConfig, CliBackendPromptContext } from "../../plugins/cli-backend.types.js";
import { annotateInterSessionPromptText } from "../../sessions/input-provenance.js";
import { settleCurrentReadPreparations } from "../../shared/current-read-authority.js";
import { prepareTtsPreferences } from "../../tts/tts-preferences.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { buildCliSessionDriftNote } from "../cli-session-drift.js";
import { buildTemporalContextText } from "../date-time.js";
import type { ResolvedPromptBuildHookResult } from "../embedded-agent-runner/run/attempt-prompt-helpers.js";
import { composeSystemPromptWithHookContext } from "../embedded-agent-runner/run/attempt-thread-helpers.js";
import {
  buildCurrentInboundPrompt,
  buildRuntimeContextCustomMessage,
} from "../embedded-agent-runner/run/runtime-context-prompt.js";
import { remapSkillReferencePaths } from "../embedded-agent-runner/sandbox-skills.js";
import { resolveSessionGitCoauthorPrompt } from "../git-coauthor-prompt.js";
import { projectRuntimeContextFragments } from "../internal-runtime-context.js";
import { buildMediaTaskRuntimeContext } from "../media-generation-task-status.js";
import { prepareModelProfilePrompt, resolveModelProfilePrompt } from "../model-profile-prompt.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import type { OperationalRunInstanceRef } from "../operational-run-instance.js";
import { applyPluginTextReplacements } from "../plugin-text-transforms.js";
import { prepareAgentPromptProjects, prepareAgentPromptRepoRoot } from "../prompt-projects.js";
import { pendingUpdateExecHint, type TurnFactsParams } from "../runtime-facts-prompt.js";
import { sessionProjectGuidanceSource } from "../session-project-guidance.js";
import {
  formatNativeModelProfilePrompt,
  type ProviderSystemPromptContribution,
} from "../system-prompt-contribution.js";
import {
  appendModelIdentitySystemPrompt,
  buildModelIdentityPromptLine,
} from "../system-prompt-model-identity.js";
import { buildProactiveSubagentOrchestrationSection } from "../ultra-orchestration.js";
import { canTransportSystemPrompt } from "./bootstrap-transport.js";
import { cliBackendLog } from "./log.js";
import { resolveCliSkillsPrompt } from "./skills-prompt.js";
import type { CliReusableSession, RunCliAgentParams } from "./types.js";

export function resolveCliModelProfilePrompt(
  params: Pick<
    Parameters<typeof prepareCandidateModelProfile>[0],
    "config" | "agentId" | "modelId" | "provider" | "runtime" | "wireModelId" | "previous"
  >,
) {
  // A provisional candidate can precede a subscription handoff or a model fallback.
  // Revalidate at the actual CLI boundary without copying embedded classes or size.
  const previous = params.previous;
  const context = previous?.modelProfile.resolved.context;
  const sameProvider = context?.providerId === params.provider;
  const { modelProfile } = prepareCandidateModelProfile({
    ...params,
    policy: sameProvider ? previous?.policy : undefined,
    modelParams:
      sameProvider && context?.canonicalModelId === params.modelId
        ? { canonicalModelId: previous?.catalogCanonicalModelId }
        : undefined,
  });
  return {
    modelProfile,
    promptContribution: resolveModelProfilePrompt(
      prepareModelProfilePrompt(modelProfile.resolved),
      params.config,
      params.provider,
    ),
  };
}

export function finalizeCliSystemPrompt(
  systemPrompt: string,
  run: {
    modelDisplay: string;
    backendResolved: {
      textTransforms?: { input?: Parameters<typeof applyPluginTextReplacements>[1] };
    };
    params: Pick<RunCliAgentParams, "sessionEntry">;
  },
): string {
  const replaced = applyPluginTextReplacements(
    systemPrompt,
    run.backendResolved.textTransforms?.input,
  );
  const model = run.params.sessionEntry?.blindPrompt ? undefined : run.modelDisplay;
  return appendModelIdentitySystemPrompt({
    systemPrompt:
      buildModelIdentityPromptLine(model) && replaced.trim().length > 0
        ? ensureSystemPromptCacheBoundary(replaced)
        : replaced,
    model,
  });
}

export function buildCliVisibleReplyGuidance(
  params: Pick<
    RunCliAgentParams,
    | "sessionKey"
    | "messageChannel"
    | "messageProvider"
    | "currentChannelId"
    | "sourceReplyDeliveryMode"
    | "privateExecWake"
    | "execCompletion"
    | "finalAnswerOnly"
  >,
  options: Pick<
    Parameters<typeof buildHarnessVisibleReplyGuidance>[0],
    "messageToolAvailable" | "requireExplicitMessageTarget"
  >,
): string {
  if (params.privateExecWake === "withheld") {
    return "The original report route could not be verified. Do not send this result. Final text stays private.";
  }
  if (params.execCompletion && params.finalAnswerOnly) {
    return "Give the result in your final answer. OpenClaw sends it only if the original conversation and account are still eligible. Otherwise OpenClaw skips the channel send, but your final answer can remain visible in the session. Do not send it separately.";
  }
  const guidance =
    params.privateExecWake === "unmarked"
      ? buildPrivateExecReplyGuidance
      : buildHarnessVisibleReplyGuidance;
  return guidance({
    ...options,
    sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
    currentConversation: {
      agentSessionKey: params.sessionKey,
      currentChannelProvider: params.messageChannel ?? params.messageProvider,
      currentChannelId: params.currentChannelId,
    },
  });
}

export function splitCliRuntimeFacts(
  systemPrompt: string,
  run: {
    runtimeFactsInTurn?: boolean;
    backendId: string;
    privateContext: boolean;
    hookResult?: ResolvedPromptBuildHookResult;
  },
) {
  return run.runtimeFactsInTurn ||
    (run.backendId === "claude-cli" && run.privateContext && !run.hookResult?.systemPrompt?.trim())
    ? splitSystemPromptRelocatableBoundary(systemPrompt)
    : undefined;
}

export async function prepareCliTurnPromptContext(
  params: Parameters<typeof buildMediaTaskRuntimeContext>[0] & {
    backend: CliBackendConfig;
    isNewSession: boolean;
    systemPrompt: string;
    context: readonly (string | undefined)[];
    runtimeContextFragments?: RunCliAgentParams["runtimeContextFragments"];
    sessionTarget?: RunCliAgentParams["sessionTarget"];
    thinkLevel?: ThinkLevel;
    nativeDelegationTools?: readonly string[];
    requesterProfileId?: string;
    configuredTimezone?: string;
    userMessage?: Parameters<typeof buildTemporalContextText>[0]["userMessage"];
    prompt: string;
    privateContext: boolean;
    backendId: string;
    runtimeFactsInTurn?: boolean;
    deliveryGuidance?: string;
    prependContext: readonly (string | undefined)[];
    promptContribution?: ProviderSystemPromptContribution;
    extraSystemPrompt?: string;
    hookResult?: ResolvedPromptBuildHookResult;
  } & TurnFactsParams,
): Promise<{
  prompt: string;
  systemPrompt: string;
  admitsModelProfile: boolean;
  promptContext?: CliBackendPromptContext;
  promptForHooks?: string;
}> {
  const runtimeFacts = splitCliRuntimeFacts(params.systemPrompt, params);
  // Resolved hook instructions must survive a failed media or node lookup.
  const replacement = params.hookResult?.systemPrompt?.trim();
  const baseSystemPrompt = replacement || (runtimeFacts?.remainingPrompt ?? params.systemPrompt);
  const systemPrompt =
    composeSystemPromptWithHookContext({
      baseSystemPrompt,
      prependSystemContext: params.hookResult?.prependSystemContext,
      appendSystemContext: params.hookResult?.appendSystemContext,
    }) ?? baseSystemPrompt;
  // Without a system carrier, add just the selected guidance and caller instructions
  // for this turn. Never duplicate the complete host prompt or override an opt-out.
  const admitsModelProfile = !replacement && params.backend.systemPromptWhen !== "never";
  const guidance =
    admitsModelProfile && !canTransportSystemPrompt(params.backend)
      ? formatNativeModelProfilePrompt(params.promptContribution, params.extraSystemPrompt)
      : undefined;
  const prependContext = [guidance, ...params.prependContext]
    .filter((value): value is string => Boolean(value?.trim()))
    .join("\n\n");
  const turnContext = params.runtimeContextFragments?.length
    ? labelRuntimeContextText(projectRuntimeContextFragments(params.runtimeContextFragments))
    : undefined;
  const requiredContext = [
    runtimeFacts?.relocatable,
    ...params.context,
    params.deliveryGuidance,
    turnContext,
  ];
  let optionalContext: (string | undefined)[] = [];
  try {
    const { resolveSystemPromptUsage } = await import("./helpers.js");
    const [mediaTaskContext, pendingUpdateHint] = await settleCurrentReadPreparations([
      buildMediaTaskRuntimeContext({
        capabilityToolNames: params.capabilityToolNames,
        sessionKey: params.sessionKey,
        agentId: params.agentId,
        includeEmptySnapshots: true,
      }),
      pendingUpdateExecHint(params),
      prepareActiveNodeContext(params.requesterProfileId),
    ] as const);
    const mediaTaskMessage = buildRuntimeContextCustomMessage(mediaTaskContext);
    optionalContext = [
      buildProactiveSubagentOrchestrationSection({
        enabled: params.thinkLevel === "ultra",
        hasSessionsSpawn: params.capabilityToolNames.has("sessions_spawn"),
        nativeDelegationTools: params.nativeDelegationTools,
      }).join("\n"),
      labelRuntimeContextText(
        buildTemporalContextText({
          configuredTimezone: params.configuredTimezone,
          userMessage: params.userMessage,
          sessionStatusAvailable: params.capabilityToolNames.has("session_status"),
        }),
      ),
      mediaTaskMessage ? labelRuntimeContextText(mediaTaskMessage.content) : undefined,
      pendingUpdateHint ? labelRuntimeContextText(pendingUpdateHint) : undefined,
      resolveSystemPromptUsage({ ...params, systemPrompt })
        ? undefined
        : buildActiveNodeContextText(params.requesterProfileId),
    ];
  } catch (error) {
    cliBackendLog.warn(`cli prompt-build hook preparation failed: ${String(error)}`);
  }
  const appendContext = [...requiredContext, ...optionalContext]
    .filter((value): value is string => Boolean(value?.trim()))
    .join("\n\n");
  const logicalPrompt = composeCliPromptContext(params.prompt, { prependContext, appendContext });
  if ((prependContext || appendContext) && params.privateContext) {
    return {
      prompt: params.prompt,
      systemPrompt,
      admitsModelProfile,
      promptContext: {
        ...(prependContext ? { prependContext } : {}),
        ...(appendContext ? { appendContext } : {}),
      },
      promptForHooks: logicalPrompt,
    };
  }
  return { prompt: logicalPrompt, systemPrompt, admitsModelProfile };
}

export function composeCliPromptContext(prompt: string, context?: CliBackendPromptContext): string {
  const prepended = context?.prependContext ? `${context.prependContext}\n\n${prompt}` : prompt;
  return context?.appendContext ? `${prepended}\n\n${context.appendContext}` : prepended;
}

export async function prepareCliSystemPrompt({
  requester,
  ...params
}: Omit<
  Parameters<typeof import("./helpers.js").buildCliAgentSystemPrompt>[0],
  | "preparedModelRuntime"
  | "preparedGitCoauthorPrompt"
  | "preparedRepoRoot"
  | "activeProjectKeys"
  | "projectKey"
  | "requesterProfileId"
  | "prepareSessionProjectGuidance"
> & {
  requester?: {
    operatorAuthority?: AdmittedRunOperatorAuthority;
    senderIsOwner?: boolean;
    operationalRunInstance?: OperationalRunInstanceRef;
  };
}): Promise<string> {
  const { buildCliAgentSystemPrompt } = await import("./helpers.js");
  const requesterProfileId = requester?.operatorAuthority?.profileId;
  let preparedModelRuntime:
    | import("../prepared-model-runtime.types.js").PreparedModelRuntimeSnapshot
    | undefined;
  if (params.config) {
    const { getPreparedModelRuntimeBorrowedSnapshot, getPreparedModelRuntimePluginGeneration } =
      await import("../prepared-model-runtime-generation-scope.js");
    const generation = getPreparedModelRuntimePluginGeneration();
    const borrowed = generation ? getPreparedModelRuntimeBorrowedSnapshot(generation) : undefined;
    const { preparedModelRuntimeConfigsMatch } = await import("../prepared-model-runtime.js");
    if (
      borrowed &&
      borrowed.agentId === params.agentId &&
      borrowed.workspaceDir === params.workspaceDir &&
      preparedModelRuntimeConfigsMatch(borrowed.config, params.config)
    ) {
      preparedModelRuntime = borrowed;
    } else {
      const { getPreparedModelCatalogOwnerSnapshot } = await import("../prepared-model-catalog.js");
      preparedModelRuntime = getPreparedModelCatalogOwnerSnapshot({
        config: params.config,
        agentId: params.agentId,
        workspaceDir: params.workspaceDir,
      });
    }
  }
  const runtimeCwd = params.cwd?.trim() || params.workspaceDir;
  const sessionId = params.sessionId?.trim();
  const projects = sessionId
    ? prepareAgentPromptProjects({
        sessionId,
        config: params.config,
        workspaceDir: runtimeCwd,
        cwd: runtimeCwd,
      })
    : prepareAgentPromptRepoRoot({
        sessionId: params.sessionId,
        config: params.config,
        workspaceDir: runtimeCwd,
        cwd: runtimeCwd,
      }).then((repoRoot) => ({
        repoRoot: repoRoot ?? null,
        projectKey: null,
        activeProjectKeys: [],
      }));
  const [, preparedProjects, preparedGitCoauthorPrompt, preparedTtsPreferences] =
    await settleCurrentReadPreparations([
      prepareActiveNodeContext(requesterProfileId),
      projects,
      resolveSessionGitCoauthorPrompt({
        config: params.config,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      }),
      params.preparedTtsPreferences ?? prepareTtsPreferences(),
    ] as const);
  return buildCliAgentSystemPrompt({
    ...params,
    requesterProfileId,
    prepareSessionProjectGuidance: sessionProjectGuidanceSource({
      workspaceDir: runtimeCwd,
      config: params.config,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      entry: params.preparedSessionEntry,
      ...requester,
    }),
    preparedRepoRoot: preparedProjects.repoRoot,
    activeProjectKeys: preparedProjects.activeProjectKeys,
    projectKey: preparedProjects.projectKey ?? undefined,
    preparedModelRuntime,
    preparedGitCoauthorPrompt,
    preparedTtsPreferences,
  });
}

export function buildCliCurrentPrompt(
  params: Pick<RunCliAgentParams, "currentInboundContext" | "inputProvenance">,
  reusableCliSession: CliReusableSession,
  notes: { sessionGapContext?: string; privateContext?: boolean } = {},
) {
  const privateContext = notes.privateContext === true;
  let context = params.currentInboundContext;
  const note =
    reusableCliSession.mode === "reuse-with-drift"
      ? buildCliSessionDriftNote(reusableCliSession.drift.reasons)
      : undefined;
  if (note && !privateContext) {
    context = context
      ? {
          ...context,
          text: [note, context.text].join("\n\n"),
          ...(context.resumableText
            ? { resumableText: [note, context.resumableText].join("\n\n") }
            : {}),
        }
      : { text: note };
  }
  return {
    prependContext: privateContext
      ? [
          notes.sessionGapContext,
          note,
          context
            ? labelRuntimeContextText(
                projectRuntimeContextFragments(
                  context.fragments ?? [{ kind: "conversation-data", text: context.text }],
                ),
              )
            : undefined,
        ]
          .filter(Boolean)
          .join("\n\n")
      : undefined,
    renderPrompt: (prompt: string, preferResumableText = false) =>
      composeCliPromptContext(
        annotateInterSessionPromptText(
          privateContext
            ? prompt
            : buildCurrentInboundPrompt({ context, prompt, preferResumableText }),
          params.inputProvenance,
        ),
        privateContext ? undefined : { prependContext: notes.sessionGapContext },
      ),
  };
}

export function prepareCliToolResolvedPrompt(
  run: RunCliAgentParams,
  messageToolAvailable: boolean,
  skills: Awaited<ReturnType<typeof resolveCliSkillsPrompt>>,
): string {
  if (run.controlOperation !== undefined) {
    return run.prompt;
  }
  const prompt =
    run.finalizePromptForResolvedTools?.({ prompt: run.prompt, messageToolAvailable }) ??
    run.prompt;
  return run.skillsSnapshot?.librarySelections?.length
    ? remapSkillReferencePaths(prompt, skills.usagePaths)
    : prompt;
}

export async function prepareCliPromptSources(params: {
  run: RunCliAgentParams;
  workspaceDir: string;
  cwd: string;
  agentId: string;
  skipTurnPreparation: boolean;
  skipSkills: boolean;
  moduleUrl: string;
}): Promise<{
  openClawReferences: Awaited<
    ReturnType<typeof import("../docs-path.js").resolveOpenClawReferencePaths>
  >;
  preparedSkills: Awaited<ReturnType<typeof resolveCliSkillsPrompt>>;
}> {
  const { run, workspaceDir, cwd, agentId } = params;
  const [openClawReferences, preparedSkills] = await settleCurrentReadPreparations([
    params.skipTurnPreparation
      ? { docsPath: null, sourcePath: null }
      : import("../docs-path.js").then(({ resolveOpenClawReferencePaths }) =>
          resolveOpenClawReferencePaths({
            workspaceDir,
            argv1: process.argv[1],
            cwd,
            moduleUrl: params.moduleUrl,
          }),
        ),
    params.skipTurnPreparation || params.skipSkills
      ? { prompt: "" }
      : resolveCliSkillsPrompt({
          run,
          workspaceDir,
          executionWorkspaceDir: cwd,
          config: run.config,
          agentId,
          sessionKey: run.sessionKey?.trim() || run.sessionId,
        }),
  ] as const);
  return { openClawReferences, preparedSkills };
}
