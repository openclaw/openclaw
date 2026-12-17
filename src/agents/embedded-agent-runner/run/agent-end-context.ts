import type { EmbeddedForegroundPromptContext } from "./params.js";
import {
  projectEmbeddedConversationContext,
  projectEmbeddedMessageContext,
  projectEmbeddedPromptExecutionContext,
} from "./shared-run-context.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type EmbeddedForegroundPromptContextRun = Pick<
  EmbeddedRunAttemptParams,
  Exclude<keyof EmbeddedForegroundPromptContext, "agentDir" | "agentId" | "cronCreatorCallerOrigin">
> &
  Pick<EmbeddedRunAttemptParams, "cronCreatorAuthorityCapability" | "sessionId" | "sessionKey"> & {
    agentId: string;
  };

export function buildEmbeddedForegroundPromptContext(
  run: EmbeddedForegroundPromptContextRun,
  agentDir: string,
): EmbeddedForegroundPromptContext {
  const callerOrigin = run.cronCreatorAuthorityCapability?.callerOrigin;
  const sessionKey = run.sessionKey?.trim() || run.sessionId;
  const sandboxSessionKey = run.sandboxSessionKey?.trim() || sessionKey;
  return {
    agentId: run.agentId,
    agentDir,
    workspaceDir: run.workspaceDir,
    cwd: run.cwd,
    sandboxSessionKey,
    sandboxAgentId:
      run.sandboxAgentId ?? (sandboxSessionKey === sessionKey ? run.agentId : undefined),
    ...projectEmbeddedConversationContext(run),
    ...projectEmbeddedMessageContext(run),
    ...projectEmbeddedPromptExecutionContext(run),
    toolBindings: run.toolBindings,
    isCanonicalWorkspace: run.isCanonicalWorkspace,
    githubPublicationAvailable: run.githubPublicationAvailable,
    skillsSnapshot: run.skillsSnapshot,
    contextWindow: run.contextWindow,
    extraSystemPrompt: run.extraSystemPrompt,
    gitCoauthorPrompt: run.gitCoauthorPrompt,
    modelThinkingCapability: run.modelThinkingCapability,
    modelFallbacksOverride: run.modelFallbacksOverride,
    ...(callerOrigin && callerOrigin.kind !== "unknown"
      ? { cronCreatorCallerOrigin: callerOrigin }
      : {}),
  };
}
