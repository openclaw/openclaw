import {
  canReadAgentHookModelContext,
  readAgentHookHistoryTail,
} from "../../gateway/agent-hook-history-reader.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { labelRuntimeContextText } from "../../llm/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { boundAgentHookHistoryEvent } from "../../plugins/agent-hook-history.js";
import type { PluginHookPromptContinuity } from "../../plugins/hook-before-agent-start.types.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { projectMemoryBudgetForRun } from "../../plugins/project-memory-budget.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { joinPresentTextSegments } from "../../shared/text/join-segments.js";
import type { BootstrapContextRunKind } from "../bootstrap-mode.js";
import type { CurrentInboundPromptContext } from "../embedded-agent-runner/run/params.js";
import { buildCurrentInboundPrompt } from "../embedded-agent-runner/run/runtime-context-prompt.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { wrapPluginSystemContextSection } from "../hook-system-context-boundary.js";
import { resolvePluginTurnContext } from "../plugin-turn-context.js";
import { pendingUpdateExecHint } from "../runtime-facts-prompt.js";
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
  recentHistoryOnly?: boolean;
  contextStartTimestamp?: number;
  ctx: AgentHarnessHookContext;
  bootstrapContextRunKind?: BootstrapContextRunKind;
  toolAuthority?: {
    fingerprint?: string;
    activeToolNames: () => readonly string[];
    assertActive: () => void;
  };
  continuity?: PluginHookPromptContinuity;
  /** The turn's callable tool names and exec inputs, for per-turn exec guidance. */
  execContext?: Pick<EmbeddedRunAttemptParams, "execOverrides" | "bashElevated"> & {
    toolNames: () => readonly string[];
  };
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
  const event = {
    prompt: inputPrompt,
    ...(params.contextStartTimestamp !== undefined
      ? { contextStartTimestamp: params.contextStartTimestamp }
      : {}),
    ...(currentUserMessageText !== undefined ? { currentUserMessage: currentUserMessageText } : {}),
    ...(currentUserMessageId !== undefined ? { currentUserMessageId } : {}),
    messages:
      hasPromptBuildHooks || hookRunner?.hasHooks("agent_turn_prepare")
        ? typeof params.messages === "function"
          ? await params.messages()
          : params.messages
        : [],
  };
  const promptEvent = params.recentHistoryOnly
    ? boundAgentHookHistoryEvent("before_prompt_build", event, true)
    : event;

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
  const exec = params.execContext;
  const pendingUpdateHint =
    exec && params.ctx.agentId && params.ctx.sessionKey
      ? await pendingUpdateExecHint({
          cfg: params.ctx.config,
          agentId: params.ctx.agentId,
          sessionKey: params.ctx.sessionKey,
          sandboxAvailable: params.ctx.sandboxed,
          execOverrides: exec.execOverrides,
          bashElevated: exec.bashElevated,
          capabilityToolNames: new Set(exec.toolNames()),
        }).catch(warnHookFailure("pending-update hint"))
      : undefined;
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
    pendingUpdateHint ? labelRuntimeContextText(pendingUpdateHint) : undefined,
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

type CompactionHookHistoryParams = {
  sessionFile: string;
  messages?: AgentMessage[];
  readModelContext?: () => Promise<AgentMessage[]>;
  ctx: AgentHarnessHookContext;
  signal?: AbortSignal;
  isActive?: () => boolean;
};

async function readCompactionHookHistory(
  params: CompactionHookHistoryParams,
  maxMessages?: number,
): Promise<{ messages?: unknown[]; messageCount: number } | undefined> {
  const target = params.ctx.historyTarget ?? {
    sessionFile: params.sessionFile,
    sessionKey: params.ctx.sessionKey,
  };
  let history: { messages?: unknown[]; messageCount: number };
  try {
    if (params.messages) {
      history = { messages: params.messages, messageCount: params.messages.length };
    } else if (
      params.readModelContext &&
      (await canReadAgentHookModelContext(target, params.signal))
    ) {
      const messages = await params.readModelContext();
      history = { messages, messageCount: messages.length };
    } else if (params.ctx.historyTarget || params.readModelContext) {
      const tail = await readAgentHookHistoryTail(target, params.signal, maxMessages);
      history = { messages: tail.messages, messageCount: tail.totalMessages };
    } else {
      history = { messageCount: -1 };
    }
  } catch (error) {
    log.warn(`compaction hook history read failed: ${String(error)}`);
    history = { messageCount: -1 };
  }
  return params.signal?.aborted || params.isActive?.() === false ? undefined : history;
}

export async function runAgentHarnessBeforeCompactionHook(
  params: CompactionHookHistoryParams,
): Promise<void> {
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("before_compaction")) {
    return;
  }
  try {
    const history = await readCompactionHookHistory(params);
    if (!history) {
      return;
    }
    await hookRunner.runBeforeCompaction(
      {
        messageCount: history.messageCount,
        ...(history.messages ? { messages: history.messages } : {}),
        sessionFile: params.sessionFile,
      },
      buildAgentHookContext(params.ctx),
    );
  } catch (error) {
    log.warn(`before_compaction hook failed: ${String(error)}`);
  }
}

export async function runAgentHarnessAfterCompactionHook(
  params: CompactionHookHistoryParams & { compactedCount: number },
): Promise<void> {
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("after_compaction")) {
    return;
  }
  try {
    const history = await readCompactionHookHistory(params, 1);
    if (!history) {
      return;
    }
    await hookRunner.runAfterCompaction(
      {
        messageCount: history.messageCount,
        compactedCount: params.compactedCount,
        sessionFile: params.sessionFile,
      },
      buildAgentHookContext(params.ctx),
    );
  } catch (error) {
    log.warn(`after_compaction hook failed: ${String(error)}`);
  }
}
