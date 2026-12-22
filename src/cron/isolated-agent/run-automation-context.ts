import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { applyLegacyHeartbeatPromptContribution } from "../../infra/heartbeat-compat.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { isExternalHookSession } from "../../security/external-content-source.js";
import { appendCronJobScratchPrompt, buildCronCommandBody } from "../run-prompt.js";
import { readCronScratchSnapshot } from "../scratch-read.js";
import { resolveCronJobsStorePathFromConfigAsync } from "../store/paths.js";
import type { CronStoredJob } from "../types.js";
import { buildCurrentConversationContextBlock } from "./run-current-context.js";

type CronSkillExpansionContext = {
  workspaceDir?: string;
  executionWorkspaceDir?: string;
  executionWorkspaceFileHost?: "gateway";
  sessionEntry?: SessionEntry;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
};

async function expandCronExplicitSkillReferences(params: {
  cfg: OpenClawConfig;
  agentId: string;
  runSessionKey: string;
  message: string;
  assertCurrent: () => void;
  skillContext: CronSkillExpansionContext;
}): Promise<string> {
  const { message } = params;
  if (!message.includes("$") && !message.trimStart().startsWith("/")) {
    return message;
  }
  const {
    expandExplicitSkillReferences,
    hasSkillReferenceCandidate,
    prepareSkillCommandsForWorkspace,
    resolveEffectiveAgentSkillFilter,
  } = await import("../../skills/discovery/chat-commands.runtime.js");
  const hasCandidate = message.trimStart().startsWith("/") || hasSkillReferenceCandidate(message);
  if (!hasCandidate) {
    return message;
  }
  const workspaceDir =
    params.skillContext.workspaceDir ??
    (await import("../../agents/agent-scope.js")).resolveAgentWorkspaceDir(
      params.cfg,
      params.agentId,
    );
  const skillFilter = resolveEffectiveAgentSkillFilter(params.cfg, params.agentId);
  const commandParams = {
    workspaceDir,
    cfg: params.cfg,
    agentId: params.agentId,
    sessionEntry: params.skillContext.sessionEntry,
    sessionKey: params.runSessionKey,
    ...(params.skillContext.executionWorkspaceDir
      ? {
          executionWorkspaceDir: params.skillContext.executionWorkspaceDir,
          executionWorkspaceFileHost: params.skillContext.executionWorkspaceFileHost,
        }
      : {}),
    ...(params.skillContext.pluginMetadataSnapshot
      ? { pluginMetadataSnapshot: params.skillContext.pluginMetadataSnapshot }
      : {}),
    ...(skillFilter ? { skillFilter } : {}),
  };
  const skillCommands = await prepareSkillCommandsForWorkspace(commandParams, params.assertCurrent);
  const allSkillCommands = skillFilter
    ? await prepareSkillCommandsForWorkspace(
        { ...commandParams, includeAllowlistHidden: true },
        params.assertCurrent,
      )
    : skillCommands;
  const expansion = expandExplicitSkillReferences({
    text: message,
    skillCommands,
    allSkillCommands,
  });
  if (expansion.error) {
    throw new Error(expansion.error);
  }
  return expansion.body;
}

async function resolveCronAutomationMessage(params: {
  cfg: OpenClawConfig;
  job: CronStoredJob;
  agentId: string;
  runSessionKey: string;
  message: string;
  sourceSessionKey?: string;
  sourceEntry?: SessionEntry;
  storePath: string;
  assertCurrent: () => void;
  isExternalHook: boolean;
  skillContext: CronSkillExpansionContext;
}): Promise<string> {
  const { job, sourceSessionKey, sourceEntry } = params;
  const conversation =
    job.sessionTarget === "current" &&
    job.payload.kind === "agentTurn" &&
    sourceSessionKey &&
    sourceEntry
      ? await buildCurrentConversationContextBlock({
          agentId: params.agentId,
          sourceSessionEntry: sourceEntry,
          sourceSessionKey,
          storePath: params.storePath,
        })
      : undefined;
  const jobMessage = job.payload.kind === "agentTurn" ? job.payload.message : params.message;
  // Only the operator-authored job message may select skills. External hook
  // content and prepended conversation context stay literal.
  const expandedMessage =
    params.isExternalHook || job.payload.kind !== "agentTurn"
      ? jobMessage
      : await expandCronExplicitSkillReferences({
          cfg: params.cfg,
          agentId: params.agentId,
          runSessionKey: params.runSessionKey,
          message: jobMessage,
          assertCurrent: params.assertCurrent,
          skillContext: {
            ...params.skillContext,
            sessionEntry: params.skillContext.sessionEntry ?? sourceEntry,
          },
        });
  const message = await applyLegacyHeartbeatPromptContribution({
    cfg: params.cfg,
    jobId: job.id,
    name: job.name,
    agentId: params.agentId,
    sessionKey: params.runSessionKey,
    prompt: expandedMessage,
    assertCurrent: params.assertCurrent,
  });
  return conversation ? `${conversation}\n\n${message}` : message;
}

export async function prepareCronAutomationPrompt(
  params: Omit<
    Parameters<typeof resolveCronAutomationMessage>[0],
    "isExternalHook" | "skillContext"
  > &
    Pick<
      Parameters<typeof buildCronCommandBody>[0],
      "baseSessionKey" | "hookExternalContentSource" | "formattedTime" | "timeLine"
    > &
    CronSkillExpansionContext & { cronStorePath?: string; signal?: AbortSignal },
) {
  const isExternalHook =
    params.hookExternalContentSource !== undefined || isExternalHookSession(params.baseSessionKey);
  const message = await resolveCronAutomationMessage({
    ...params,
    isExternalHook,
    skillContext: params,
  });
  const prompt = buildCronCommandBody({ ...params, message });
  const scratchSnapshot = await readCronScratchSnapshot(
    params.cronStorePath ?? (await resolveCronJobsStorePathFromConfigAsync(params.cfg)),
    { kind: "job", jobId: params.job.id, createdAtMsFallback: params.job.createdAtMs },
    {},
    { assertCurrent: params.assertCurrent, signal: params.signal },
  );
  return {
    ...prompt,
    commandBody: appendCronJobScratchPrompt(prompt.commandBody, scratchSnapshot?.state.scratch),
  };
}
