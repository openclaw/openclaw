import {
  ensureSystemPromptCacheBoundary,
  splitSystemPromptRelocatableBoundary,
} from "@openclaw/ai/internal/shared";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { buildHarnessVisibleReplyGuidance } from "../../auto-reply/source-reply-delivery-mode.js";
import type { ThinkLevel } from "../../auto-reply/thinking.js";
import { hashRuntimeConfigValue } from "../../config/runtime-snapshot-value-fact.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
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
import { applyPluginTextReplacements } from "../plugin-text-transforms.js";
import { prepareAgentPromptRepoRoot } from "../prompt-projects.js";
import { sessionProjectGuidanceSource } from "../session-project-guidance.js";
import {
  appendModelIdentitySystemPrompt,
  buildModelIdentityPromptLine,
} from "../system-prompt-model-identity.js";
import { buildProactiveSubagentOrchestrationSection } from "../ultra-orchestration.js";
import { cliBackendLog } from "./log.js";
import { resolveCliSkillsPrompt } from "./skills-prompt.js";
import type { CliReusableSession, RunCliAgentParams } from "./types.js";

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
  // A blind child's prompt never names its own model.
  const model = run.params.sessionEntry?.blindPrompt ? undefined : run.modelDisplay;
  // Identity belongs after the cache boundary even for marker-free hook overrides.
  // Otherwise idle and active turns would place it on different sides of the prefix.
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
  >,
  options: Pick<
    Parameters<typeof buildHarnessVisibleReplyGuidance>[0],
    "messageToolAvailable" | "requireExplicitMessageTarget"
  >,
): string {
  return buildHarnessVisibleReplyGuidance({
    ...options,
    sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
    currentConversation: {
      agentSessionKey: params.sessionKey,
      currentChannelProvider: params.messageChannel ?? params.messageProvider,
      currentChannelId: params.currentChannelId,
    },
  });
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
    prompt: string;
    privateContext: boolean;
    backendId: string;
    runtimeFactsInTurn?: boolean;
    deliveryGuidance?: string;
    prependContext: readonly (string | undefined)[];
    hookResult?: ResolvedPromptBuildHookResult;
  },
): Promise<{
  prompt: string;
  systemPrompt: string;
  promptContext?: CliBackendPromptContext;
  promptForHooks?: string;
}> {
  // The local Claude plugin delivers current facts privately, outside its reusable system prompt.
  const runtimeFacts =
    params.runtimeFactsInTurn ||
    (params.backendId === "claude-cli" &&
      params.privateContext &&
      !params.hookResult?.systemPrompt?.trim())
      ? splitSystemPromptRelocatableBoundary(params.systemPrompt)
      : undefined;
  let systemPrompt = runtimeFacts?.remainingPrompt ?? params.systemPrompt;
  const prependContext = params.prependContext
    .filter((value): value is string => Boolean(value?.trim()))
    .join("\n\n");
  // Optional context failures must not erase Runtime facts or delivery instructions.
  let appendContext = [runtimeFacts?.relocatable, params.deliveryGuidance]
    .filter((value): value is string => Boolean(value?.trim()))
    .join("\n\n");
  try {
    const { resolveSystemPromptUsage } = await import("./helpers.js");
    const [mediaTaskContext] = await settleCurrentReadPreparations([
      buildMediaTaskRuntimeContext({
        capabilityToolNames: params.capabilityToolNames,
        sessionKey: params.sessionKey,
        agentId: params.agentId,
        includeEmptySnapshots: true,
      }),
      prepareActiveNodeContext(params.requesterProfileId),
    ] as const);
    const mediaTaskMessage = buildRuntimeContextCustomMessage(mediaTaskContext);
    const preparedAppendContext = [
      runtimeFacts?.relocatable,
      ...params.context,
      params.deliveryGuidance,
      params.runtimeContextFragments?.length
        ? labelRuntimeContextText(projectRuntimeContextFragments(params.runtimeContextFragments))
        : undefined,
      buildProactiveSubagentOrchestrationSection({
        enabled: params.thinkLevel === "ultra",
        hasSessionsSpawn: params.capabilityToolNames.has("sessions_spawn"),
        nativeDelegationTools: params.nativeDelegationTools,
      }).join("\n"),
      labelRuntimeContextText(
        buildTemporalContextText({
          configuredTimezone: params.configuredTimezone,
          sessionStatusAvailable: params.capabilityToolNames.has("session_status"),
        }),
      ),
      mediaTaskMessage ? labelRuntimeContextText(mediaTaskMessage.content) : undefined,
      // Native-prompt owners and first-only resumes do not receive the current runtime line.
      resolveSystemPromptUsage({ ...params, systemPrompt })
        ? undefined
        : buildActiveNodeContextText(params.requesterProfileId),
    ]
      .filter((value): value is string => Boolean(value?.trim()))
      .join("\n\n");
    appendContext = preparedAppendContext;
    const hookSystemPrompt = params.hookResult?.systemPrompt?.trim();
    if (hookSystemPrompt) {
      systemPrompt = hookSystemPrompt;
    }
    systemPrompt =
      composeSystemPromptWithHookContext({
        baseSystemPrompt: systemPrompt,
        prependSystemContext: params.hookResult?.prependSystemContext,
        appendSystemContext: params.hookResult?.appendSystemContext,
      }) ?? systemPrompt;
  } catch (error) {
    cliBackendLog.warn(`cli prompt-build hook preparation failed: ${String(error)}`);
  }
  const logicalPrompt = composeCliPromptContext(params.prompt, { prependContext, appendContext });
  if ((prependContext || appendContext) && params.privateContext) {
    // The plugin transports private context separately; policy hooks still see all of it.
    return {
      prompt: params.prompt,
      systemPrompt,
      promptContext: {
        ...(prependContext ? { prependContext } : {}),
        ...(appendContext ? { appendContext } : {}),
      },
      promptForHooks: logicalPrompt,
    };
  }
  return { prompt: logicalPrompt, systemPrompt };
}

/** Logical input for raw transports, policy hooks, and bounded diagnostics. */
export function composeCliPromptContext(prompt: string, context?: CliBackendPromptContext): string {
  const prepended = context?.prependContext ? `${context.prependContext}\n\n${prompt}` : prompt;
  return context?.appendContext ? `${prepended}\n\n${context.appendContext}` : prepended;
}

/**
 * The prepared snapshot only supplies alias hints here. Reply runs resolve web tool keys that the
 * published config may keep as SecretRefs; those keys never select a model or alias.
 */
function sameConfigExceptWebToolKeys(left: OpenClawConfig, right: OpenClawConfig): boolean {
  try {
    return (
      hashRuntimeConfigValue(withoutWebToolKeys(left)) ===
      hashRuntimeConfigValue(withoutWebToolKeys(right))
    );
  } catch {
    return false;
  }
}

function withoutWebToolKeys(config: OpenClawConfig): OpenClawConfig {
  const copy = structuredClone(config);
  for (const entry of Object.values(copy.plugins?.entries ?? {})) {
    for (const tool of [entry?.config?.webSearch, entry?.config?.webFetch]) {
      if (isRecord(tool)) {
        delete tool.apiKey;
      }
    }
  }
  return copy;
}

export async function prepareCliSystemPrompt({
  requester,
  ...params
}: Omit<
  Parameters<typeof import("./helpers.js").buildCliAgentSystemPrompt>[0],
  | "preparedModelRuntime"
  | "preparedGitCoauthorPrompt"
  | "preparedRepoRoot"
  | "requesterProfileId"
  | "prepareSessionProjectGuidance"
> & {
  requester?: { operatorAuthority?: AdmittedRunOperatorAuthority; senderIsOwner?: boolean };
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
    const config = params.config;
    // Channel turns run on an equivalent config clone; match by fingerprint like lease borrowing.
    const sameAliases = (snapshot: typeof borrowed) =>
      snapshot &&
      (preparedModelRuntimeConfigsMatch(snapshot.config, config) ||
        sameConfigExceptWebToolKeys(snapshot.config, config))
        ? snapshot
        : undefined;
    if (
      borrowed &&
      borrowed.agentId === params.agentId &&
      borrowed.workspaceDir === params.workspaceDir &&
      sameAliases(borrowed)
    ) {
      preparedModelRuntime = borrowed;
    } else {
      const {
        getPreparedModelCatalogOwnerSnapshot,
        getPublishedPreparedModelCatalogOwnerSnapshot,
      } = await import("../prepared-model-catalog.js");
      const owner = { config, agentId: params.agentId, workspaceDir: params.workspaceDir };
      // Queued follow-ups run outside any plugin generation, so they read the catalog owner.
      preparedModelRuntime =
        getPreparedModelCatalogOwnerSnapshot(owner) ??
        sameAliases(getPublishedPreparedModelCatalogOwnerSnapshot(owner));
    }
  }
  const [, preparedGitCoauthorPrompt, preparedTtsPreferences] = await settleCurrentReadPreparations(
    [
      prepareActiveNodeContext(requesterProfileId),
      resolveSessionGitCoauthorPrompt({
        config: params.config,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      }),
      params.preparedTtsPreferences ?? prepareTtsPreferences(),
    ] as const,
  );
  const runtimeCwd = params.cwd?.trim() || params.workspaceDir;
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
    preparedRepoRoot: await prepareAgentPromptRepoRoot({
      sessionId: params.sessionId,
      config: params.config,
      workspaceDir: runtimeCwd,
      cwd: runtimeCwd,
    }),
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
    // Private transports use producer fragments, as steering does, so metadata
    // cannot become authored text or promote quoted data into host instructions.
    // Legacy compact/inline rendering remains the raw transport contract.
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
