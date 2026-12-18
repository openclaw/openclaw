import { isEmbeddedMode } from "../../../infra/embedded-mode.js";
import { buildBootstrapBudgetState, buildBootstrapInjectionStats } from "../../bootstrap-budget.js";
import {
  hasCompletedBootstrapTurn,
  makeBootstrapWarn,
  resolveBootstrapFilesForRun,
  resolveContextInjectionMode,
} from "../../bootstrap-files.js";
import {
  isPrimaryBootstrapRun,
  resolveWorkspaceBootstrapRouting,
} from "../../bootstrap-routing.js";
import {
  buildBootstrapContextForFiles,
  prepareBootstrapProfileBudget,
} from "../../embedded-agent-helpers/bootstrap.js";
import type { EmbeddedContextFile } from "../../embedded-agent-helpers/context-file.js";
import type { PreparedModelProfile } from "../../model-profile.types.js";
import { admittedWorkspaceMemoryPath } from "../../project-memory-bootstrap.js";
import { isUnreadableWorkspaceBootstrapFile } from "../../workspace-bootstrap-read.js";
import {
  DEFAULT_BOOTSTRAP_FILENAME,
  isWorkspaceBootstrapPending,
  type WorkspaceBootstrapFile,
} from "../../workspace.js";
import { log } from "../logger.js";
import type { EmbeddedAttemptSetup } from "./attempt-setup.js";
import { resolveEmbeddedBootstrapWorkspace } from "./bootstrap-workspace.js";
import type { EmbeddedRunAttemptBase, EmbeddedRunAttemptParams } from "./types.js";

export async function prepareEmbeddedAttemptBootstrap(params: {
  attempt: Omit<EmbeddedRunAttemptBase, "workspaceDir" | "prompt" | "timeoutMs" | "runId"> &
    Pick<EmbeddedRunAttemptParams, "operation" | "preparedModelRuntime" | "admittedRunContext">;
  modelProfile: PreparedModelProfile | undefined;
  setup: Pick<
    EmbeddedAttemptSetup,
    "effectiveWorkspace" | "resolvedWorkspace" | "sessionAgentId" | "sessionWorktreePath"
  > & {
    prepStages?: Pick<EmbeddedAttemptSetup["prepStages"], "mark">;
  };
  hasReadTool: boolean;
  isRawModelRun: boolean;
}) {
  const { attempt } = params;
  const {
    workspaceDir: bootstrapWorkspaceDir,
    executionWorkspaceDir,
    remapContextFiles,
  } = await resolveEmbeddedBootstrapWorkspace(attempt, params.setup);
  const suppressAmbientContext =
    params.isRawModelRun || attempt.operation === "settled-tool-finalization";
  const contextInjectionMode = resolveContextInjectionMode(
    attempt.config,
    params.setup.sessionAgentId,
  );
  const bootstrapWarn = makeBootstrapWarn({
    sessionLabel: attempt.sessionKey ?? attempt.sessionId,
    workspaceDir: bootstrapWorkspaceDir,
    warn: (message) => log.warn(message),
  });
  const profileBudget = prepareBootstrapProfileBudget(
    params.modelProfile?.workspaceContext?.defaults,
  );
  const resolveWorkspaceBootstrapFiles = () =>
    resolveBootstrapFilesForRun({
      profileBudget,
      admittedRunContext: attempt.admittedRunContext,
      bootstrapUserProfileId: attempt.sessionUserProfileId,
      config: attempt.config,
      sessionKey: attempt.sessionKey,
      sessionId: attempt.sessionId,
      chatType: attempt.chatType,
      workspaceDir: bootstrapWorkspaceDir,
      executionWorkspaceDir,
      agentId: params.setup.sessionAgentId,
      warn: bootstrapWarn,
      contextMode: attempt.bootstrapContextMode,
      runKind: attempt.bootstrapContextRunKind,
    });
  let completedBootstrapTurn: boolean | undefined;
  const hasCompletedBootstrapTurnForAttempt = async () =>
    (completedBootstrapTurn ??= await hasCompletedBootstrapTurn(attempt.sessionTarget));
  const resolveBootstrapRouting = (bootstrapFiles?: readonly WorkspaceBootstrapFile[]) =>
    resolveWorkspaceBootstrapRouting({
      bootstrapContextRunKind: attempt.bootstrapContextRunKind,
      trigger: attempt.trigger,
      sessionKey: attempt.sessionKey,
      isCanonicalWorkspace: attempt.isCanonicalWorkspace,
      isWorkspaceBootstrapPending,
      bootstrapFiles,
      isPrimaryRun: isPrimaryBootstrapRun(attempt.sessionKey),
      effectiveWorkspace: params.setup.effectiveWorkspace,
      resolvedWorkspace: bootstrapWorkspaceDir,
      hasBootstrapFileAccess: params.hasReadTool,
    });
  const shouldProbeContinuationSkip =
    !suppressAmbientContext &&
    contextInjectionMode === "continuation-skip" &&
    (await hasCompletedBootstrapTurnForAttempt());
  let preloadedBootstrapFiles: WorkspaceBootstrapFile[] | undefined;
  let bootstrapRouting =
    shouldProbeContinuationSkip || suppressAmbientContext || contextInjectionMode === "never"
      ? await resolveBootstrapRouting()
      : undefined;
  if (
    !suppressAmbientContext &&
    contextInjectionMode !== "never" &&
    (bootstrapRouting === undefined || bootstrapRouting.bootstrapMode === "full")
  ) {
    preloadedBootstrapFiles = await resolveWorkspaceBootstrapFiles();
    bootstrapRouting = await resolveBootstrapRouting(preloadedBootstrapFiles);
  }
  bootstrapRouting ??= await resolveBootstrapRouting(preloadedBootstrapFiles);
  const bootstrapMode = bootstrapRouting.bootstrapMode;
  const effectiveContextInjectionMode = suppressAmbientContext ? "never" : contextInjectionMode;
  const bootstrapContextMode = attempt.bootstrapContextMode;
  const bootstrapContextRunKind = attempt.bootstrapContextRunKind ?? "default";
  const deliversCompleteWorkspaceContext = bootstrapRouting.deliversCompleteWorkspaceContext;
  const isContinuationTurn =
    bootstrapMode !== "full" &&
    effectiveContextInjectionMode === "continuation-skip" &&
    (await hasCompletedBootstrapTurnForAttempt());
  const shouldSkipBootstrapInjection =
    effectiveContextInjectionMode === "never" || isContinuationTurn;
  let hookAdjustedBootstrapFiles: WorkspaceBootstrapFile[] = [];
  let resolvedContextFiles: EmbeddedContextFile[] = [];
  if (effectiveContextInjectionMode !== "never") {
    hookAdjustedBootstrapFiles =
      preloadedBootstrapFiles ?? (await resolveWorkspaceBootstrapFiles());
    resolvedContextFiles = buildBootstrapContextForFiles(hookAdjustedBootstrapFiles, {
      profileBudget,
      admittedRunContext: attempt.admittedRunContext,
      config: attempt.config,
      agentId: params.setup.sessionAgentId,
      warn: bootstrapWarn,
    });
  }
  const shouldRecordCompletedBootstrapTurn =
    !shouldSkipBootstrapInjection &&
    bootstrapContextMode !== "lightweight" &&
    bootstrapContextRunKind !== "cron" &&
    deliversCompleteWorkspaceContext &&
    !hookAdjustedBootstrapFiles.some(isUnreadableWorkspaceBootstrapFile) &&
    (bootstrapMode === "full" || effectiveContextInjectionMode === "continuation-skip");
  params.setup.prepStages?.mark("bootstrap-context");
  const injectedContextFiles = bootstrapRouting.includeBootstrapInSystemContext
    ? resolvedContextFiles
    : resolvedContextFiles.filter((file) => !/(^|[\\/])BOOTSTRAP\.md$/iu.test(file.path.trim()));
  const bootstrapInjectionStats = buildBootstrapInjectionStats({
    bootstrapFiles: hookAdjustedBootstrapFiles,
    injectedFiles: injectedContextFiles,
    profileBudget,
  });
  const contextFiles = remapContextFiles(injectedContextFiles);
  const bootstrapBudgetFiles = bootstrapRouting.includeBootstrapInSystemContext
    ? bootstrapInjectionStats
    : bootstrapInjectionStats.filter(
        (_, index) => hookAdjustedBootstrapFiles[index]!.name !== DEFAULT_BOOTSTRAP_FILENAME,
      );
  const bootstrapBudget = buildBootstrapBudgetState({
    config: attempt.config,
    agentId: params.setup.sessionAgentId,
    files: bootstrapBudgetFiles,
    seenSignatures: attempt.bootstrapPromptWarningSignaturesSeen,
    previousSignature: attempt.bootstrapPromptWarningSignature,
  });
  const workspaceNotes: string[] = [];
  if (
    params.hasReadTool &&
    effectiveContextInjectionMode !== "never" &&
    params.setup.sessionWorktreePath === executionWorkspaceDir
  ) {
    workspaceNotes.push(
      "Read AGENTS.md from the checkout root down to each target file. Avoid recursive searches across sibling worktrees.",
    );
  }
  if (isEmbeddedMode()) {
    workspaceNotes.push(
      "Running in local embedded mode (no gateway). Most tools work locally. Gateway-dependent tools (canvas, nodes, cron, message, sessions_send, sessions_spawn, gateway) are unavailable. Subagent kill/steer require a gateway. Do not attempt to read gateway-specific files such as sessions.json, gateway.log, or gateway.pid.",
    );
  }

  const workspaceMemoryPath = admittedWorkspaceMemoryPath(
    bootstrapWorkspaceDir,
    hookAdjustedBootstrapFiles,
    injectedContextFiles,
    attempt.preparedModelRuntime?.activeProjectKeys,
  );
  return {
    ...bootstrapBudget,
    ...(workspaceMemoryPath && { workspaceMemoryPath }),
    bootstrapMode,
    bootstrapCompleted: bootstrapRouting.bootstrapCompleted,
    contextFiles,
    bootstrapInjectionStats,
    shouldRecordCompletedBootstrapTurn,
    workspaceNotes,
  };
}
