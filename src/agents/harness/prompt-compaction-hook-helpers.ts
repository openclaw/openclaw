import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { labelRuntimeContextText } from "../../llm/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PluginHookPromptContinuity } from "../../plugins/hook-before-agent-start.types.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { projectMemoryBudgetForRun } from "../../plugins/project-memory-budget.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { joinPresentTextSegments } from "../../shared/text/join-segments.js";
import type { BootstrapContextRunKind } from "../bootstrap-mode.js";
import type { CurrentInboundPromptContext } from "../embedded-agent-runner/run/params.js";
import { buildCurrentInboundPrompt } from "../embedded-agent-runner/run/runtime-context-prompt.js";
import { wrapPluginSystemContextSection } from "../hook-system-context-boundary.js";
import { resolvePluginTurnContext } from "../plugin-turn-context.js";
import { pendingUpdateExecHint, type TurnFactsParams } from "../runtime-facts-prompt.js";
import type { AgentMessage } from "../runtime/index.js";
import { buildAgentHookContext, type AgentHarnessHookContext } from "./hook-context.js";
import { settlePromptToolNarrowing } from "./prompt-tool-narrowing.js";

const log = createSubsystemLogger("agents/harness");

const warnHookFailure = (hook: string) => (error: unknown) => {
  log.warn(`${hook} hook failed: ${String(error)}`);
  return undefined;
};

type AgentHarnessPromptBuildResult = {
  prompt: string;
  developerInstructions: string;
  systemPromptReplaced?: true;
  threadDeveloperInstructions?: string;
  turnDeveloperInstructions?: string;
  toolsAllow?: string[];
  promptInputRange?: { start: number; end: number };
};

type AgentHarnessDeveloperInstructionBuilder = {
  build: (params: { toolsAllow?: string[]; hasToolRestrictions: boolean }) => string | undefined;
};

export async function resolveAgentHarnessBeforePromptBuildResult(params: {
  prompt: string;
  currentInboundContext?: CurrentInboundPromptContext;
  currentUserMessage?: string | Pick<PersistedUserTurnMessage, "content" | "idempotencyKey">;
  currentUserMessageId?: string;
  developerInstructions: string | AgentHarnessDeveloperInstructionBuilder;
  messages: unknown[] | (() => Promise<unknown[]>);
  ctx: AgentHarnessHookContext;
  bootstrapContextRunKind?: BootstrapContextRunKind;
  toolAuthority?: {
    fingerprint?: string;
    activeToolNames: () => readonly string[];
    assertActive: () => void;
  };
  continuity?: PluginHookPromptContinuity;
  execHint?: Pick<TurnFactsParams, "execOverrides" | "bashElevated" | "sandboxSessionKey">;
  execTools?: () => readonly string[];
}): Promise<AgentHarnessPromptBuildResult> {
  const inputPrompt = buildCurrentInboundPrompt({
    context: params.currentInboundContext,
    prompt: params.prompt,
  });
  const hookRunner = getGlobalHookRunner();
  const hasPromptBuildHooks = Boolean(hookRunner?.hasHooks("before_prompt_build"));
  const hookCtx = buildAgentHookContext(params.ctx);
  const projectMemoryBudget = projectMemoryBudgetForRun(
    hookCtx.runId ? getAgentRunContext(hookCtx.runId) : undefined,
  );
  const currentUserMessage = params.currentUserMessage;
  const currentUserMessageText =
    typeof currentUserMessage === "string"
      ? currentUserMessage
      : currentUserMessage
        ? typeof currentUserMessage.content === "string"
          ? currentUserMessage.content
          : currentUserMessage.content
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join("\n")
        : undefined;
  const currentUserMessageId =
    params.currentUserMessageId ??
    (typeof currentUserMessage === "object" ? currentUserMessage.idempotencyKey : undefined);
  const promptEvent = {
    prompt: inputPrompt,
    ...(currentUserMessageText !== undefined ? { currentUserMessage: currentUserMessageText } : {}),
    ...(currentUserMessageId !== undefined ? { currentUserMessageId } : {}),
    messages:
      hasPromptBuildHooks || hookRunner?.hasHooks("agent_turn_prepare")
        ? typeof params.messages === "function"
          ? await params.messages()
          : params.messages
        : [],
  };

  const turnContext = await resolvePluginTurnContext({
    config: params.ctx.config ?? {},
    prompt: inputPrompt,
    messages: promptEvent.messages,
    hookCtx,
    hookRunner,
  });
  const promptBuildResult =
    hookRunner && hasPromptBuildHooks
      ? await hookRunner
          .runBeforePromptBuild(promptEvent, hookCtx, projectMemoryBudget)
          .catch(warnHookFailure("before_prompt_build"))
      : undefined;
  settlePromptToolNarrowing(promptBuildResult?.toolsAllow);
  const developerInstructions = resolveDeveloperInstructions(
    params.developerInstructions,
    promptBuildResult?.toolsAllow,
  );
  const toolAuthority = params.toolAuthority;
  const toolAuthorityFingerprint = toolAuthority?.fingerprint?.trim();
  const authorizedPromptBuildResult =
    hookRunner && toolAuthorityFingerprint && toolAuthority
      ? await hookRunner
          .runAuthorizedPromptBuild(
            { ...promptEvent, ...(params.continuity ? { continuity: params.continuity } : {}) },
            hookCtx,
            {
              toolAuthorityFingerprint,
              activeToolNames: toolAuthority.activeToolNames(),
              assertHostActive: toolAuthority.assertActive,
              projectMemoryBudget,
            },
          )
          .catch(warnHookFailure("authorized before_prompt_build"))
      : undefined;
  const { ctx, execHint } = params;
  let hint: string | undefined;
  if (execHint && ctx.agentId && ctx.sessionKey) {
    try {
      hint = await pendingUpdateExecHint({
        cfg: ctx.config,
        agentId: ctx.agentId,
        sessionKey: ctx.sessionKey,
        sandboxAvailable: ctx.sandboxed,
        execOverrides: execHint.execOverrides,
        bashElevated: execHint.bashElevated,
        sandboxSessionKey: execHint.sandboxSessionKey,
        capabilityToolNames: new Set(params.execTools?.() ?? toolAuthority?.activeToolNames()),
      });
    } catch (error) {
      warnHookFailure("pending-update hint")(error);
    }
  }
  const replacementSystemPrompt = promptBuildResult?.systemPrompt;
  const systemPromptReplaced = typeof replacementSystemPrompt === "string";
  const systemPrompt = systemPromptReplaced ? replacementSystemPrompt : developerInstructions;
  const promptPrefix = joinPresentTextSegments([
    turnContext.prependContext,
    promptBuildResult?.prependContext,
    authorizedPromptBuildResult?.prependContext,
  ]);
  const promptSuffix = joinPresentTextSegments([
    turnContext.appendContext,
    promptBuildResult?.appendContext,
    authorizedPromptBuildResult?.appendContext,
    hint ? labelRuntimeContextText(hint) : undefined,
  ]);
  const prompt = joinPresentTextSegments([promptPrefix, inputPrompt, promptSuffix]) ?? inputPrompt;
  const promptInputStart =
    inputPrompt.length === 0
      ? (promptPrefix?.length ?? 0)
      : promptPrefix
        ? promptPrefix.length + 2
        : 0;
  const prependSystemContext = wrapPluginSystemContextSection(
    promptBuildResult?.prependSystemContext,
  );
  const appendSystemContext = wrapPluginSystemContextSection(
    promptBuildResult?.appendSystemContext,
  );
  const turnDeveloperInstructions = joinPresentTextSegments([
    prependSystemContext,
    appendSystemContext,
  ]);
  return {
    prompt,
    ...(promptBuildResult?.toolsAllow !== undefined
      ? { toolsAllow: promptBuildResult.toolsAllow }
      : {}),
    developerInstructions:
      joinPresentTextSegments([prependSystemContext, systemPrompt, appendSystemContext]) ??
      systemPrompt,
    ...(systemPromptReplaced ? { systemPromptReplaced: true as const } : {}),
    ...(turnDeveloperInstructions
      ? { threadDeveloperInstructions: systemPrompt, turnDeveloperInstructions }
      : {}),
    promptInputRange: {
      start: promptInputStart,
      end: promptInputStart + inputPrompt.length,
    },
  };
}

function resolveDeveloperInstructions(
  instructions: string | AgentHarnessDeveloperInstructionBuilder,
  toolsAllow?: string[],
): string {
  return typeof instructions === "string"
    ? instructions
    : (instructions.build({
        toolsAllow,
        hasToolRestrictions:
          toolsAllow !== undefined && !toolsAllow.some((name) => name.trim() === "*"),
      }) ?? "");
}

export async function runAgentHarnessBeforeCompactionHook(params: {
  sessionFile: string;
  messages?: AgentMessage[];
  ctx: AgentHarnessHookContext;
}): Promise<void> {
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("before_compaction")) {
    return;
  }
  try {
    await hookRunner.runBeforeCompaction(
      {
        messageCount: params.messages?.length ?? -1,
        ...(params.messages ? { messages: params.messages } : {}),
        sessionFile: params.sessionFile,
      },
      buildAgentHookContext(params.ctx),
    );
  } catch (error) {
    log.warn(`before_compaction hook failed: ${String(error)}`);
  }
}

export async function runAgentHarnessAfterCompactionHook(params: {
  sessionFile: string;
  messages?: AgentMessage[];
  ctx: AgentHarnessHookContext;
  compactedCount: number;
}): Promise<void> {
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("after_compaction")) {
    return;
  }
  try {
    await hookRunner.runAfterCompaction(
      {
        messageCount: params.messages?.length ?? -1,
        compactedCount: params.compactedCount,
        sessionFile: params.sessionFile,
      },
      buildAgentHookContext(params.ctx),
    );
  } catch (error) {
    log.warn(`after_compaction hook failed: ${String(error)}`);
  }
}
