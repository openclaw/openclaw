import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { bindCliDeliveryMirrorCheckpoint } from "../../config/sessions/session-message-rewrite.js";
import { adoptCommittedTranscriptTurnWriter } from "../../config/sessions/session-transcript-turn-state.js";
import { createSessionTurnHistory } from "../../config/sessions/session-turn-history.js";
import { applyBeforeMessageWriteToAssistant } from "../../config/sessions/transcript-assistant-message.js";
import {
  captureOwnedTranscriptWriteAssertion,
  withSessionTranscriptWriteAssertion,
} from "../../config/sessions/transcript-write-context.js";
import { buildGenericCliContextEngineHostSupport } from "../../context-engine/host-compat.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { estimateTranscriptUsageCost } from "../../infra/session-cost-usage-pricing.js";
import type { StopReason, Usage } from "../../llm/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  captureModelCostPricing,
  resolveModelCostConfig,
} from "../../model-catalog/usage-pricing.js";
import { extractAssistantTranscriptSourceText } from "../../shared/chat-message-content.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import type {
  CliNativeReply,
  CliOutput,
  CliPendingReply,
  CliPreToolText,
  CliUsage,
} from "../cli-output-contracts.js";
import { buildCliTranscriptCounters, resolveCliTranscriptUsage } from "../cli-transcript-usage.js";
import { isMessagingToolSendAction } from "../embedded-agent-messaging.js";
import type { EmbeddedAgentMeta } from "../embedded-agent-runner/result.types.js";
import {
  awaitAgentEndSideEffects,
  runAgentEndSideEffectsAsync,
} from "../harness/agent-end-side-effects.js";
import { buildAgentRunBlockedUserMessage } from "../harness/before-agent-run.js";
import {
  finalizeHarnessContextEngineTurn,
  runHarnessContextEngineMaintenance,
} from "../harness/context-engine-lifecycle.js";
import type { ContextHandoffRecord } from "../harness/context-handoff.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../harness/hook-helpers.js";
import { projectAgentHarnessTranscriptMessageForDisplay } from "../harness/transcript-visibility.js";
import { readAgentRunAbortCause } from "../run-termination.js";
import type { AgentMessage } from "../runtime/index.js";
import { withSessionManagerWrite } from "../sessions/session-manager-write-admission.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../stream-message-shared.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import {
  cacheCoverageFields,
  mergeCacheTelemetry,
  unmeasuredCacheInput,
  USAGE_COST_COMPONENTS,
} from "../usage.js";
import {
  cliAssistantItemId,
  cliInterimAssistantItemId,
  cliNativeReplyKey,
  cliUsageItemId,
} from "./assistant-identity.js";
import type { readClaudeChildUsage } from "./claude-child-usage.js";
import { extractCliMessagingContent } from "./execute-messaging.js";
import type { PreparedCliRunContext, RunCliAgentParams } from "./types.js";

const log = createSubsystemLogger("agents/cli-runner");

export function buildCliHookUserMessage(prompt: string): Extract<AgentMessage, { role: "user" }> {
  return {
    role: "user",
    content: prompt,
    timestamp: Date.now(),
  };
}

export function resolveCliAssistantStopReason(output: CliOutput): StopReason {
  return output.terminalInterruption ? "aborted" : "stop";
}

function cliTurnScope(params: RunCliAgentParams) {
  const { config, runId } = params;
  const sessionKey = params.sessionKey?.trim() || params.sessionId;
  const agentId = resolveSessionAgentId({ agentId: params.agentId, config, sessionKey });
  return {
    agentId,
    sessionId: params.sessionId,
    sessionKey,
    storePath:
      params.storePath ??
      params.sessionTarget?.storePath ??
      resolveSessionStorePathCore(config?.session?.store, { agentId }),
    expectedLifecycleRevision: params.expectedLifecycleRevision,
    expectedWriterRunId: params.expectedWriterRunId,
    runId,
    config,
    signal: params.abortSignal,
  };
}

type CliAssistantRow = Parameters<typeof applyBeforeMessageWriteToAssistant>[0]["message"] & {
  idempotencyKey: string;
};

type CliAssistantSave = {
  owned: boolean;
  cliUsageWrite?: EmbeddedAgentMeta["cliUsageWrite"];
  idempotencyKey?: string;
  committedCheckpointId?: string;
  terminalAnchor?: import("../../config/sessions/session-accessor.js").TranscriptEntryAnchor;
};

type CliTurn = {
  history: ReturnType<typeof createSessionTurnHistory>;
  savedByReplyKey: Map<string, { text: string; save: Promise<CliAssistantSave> }>;
};

function createCliTurn(runParams: RunCliAgentParams): CliTurn {
  return { history: createSessionTurnHistory(cliTurnScope(runParams)), savedByReplyKey: new Map() };
}

export function collectCliNativeReplies(
  runParams: RunCliAgentParams,
  modelId: string,
  formatReport?: (text: string) => string | undefined,
) {
  const replies = new Map<string, CliNativeReply>();
  const turn = createCliTurn(runParams);
  const savesReplies =
    runParams.persistAssistantTranscript &&
    runParams.sessionKey &&
    runParams.currentInboundEventKind !== "room_event";
  let readPending: (() => CliPendingReply[]) | undefined;
  const sentByTool = new Set<CliNativeReply>();
  const held = new Set<string>();
  const saveReply = (reply: CliNativeReply) => {
    const key = cliNativeReplyKey(reply);
    if (
      !savesReplies ||
      reply.line !== undefined ||
      held.has(reply.externalId) ||
      sentByTool.has(reply) ||
      turn.savedByReplyKey.has(key)
    ) {
      return;
    }
    const save = persistCliNativeReply({ runParams, turn, modelId, stopReason: "stop" }, reply);
    turn.savedByReplyKey.set(key, { text: reply.text, save });
  };
  const saveReplies = () => replies.forEach(saveReply);
  const settle = (heldIds?: readonly string[]) => {
    if (heldIds) {
      heldIds.forEach((id) => held.add(id));
      return;
    }
    held.clear();
    saveReplies();
  };
  return {
    replies,
    turn,
    callbacks: {
      onPendingReply: (read: () => CliPendingReply[]) => {
        readPending = read;
      },
      onNativeReply: (reply: CliNativeReply) => {
        const report = formatReport?.(reply.text);
        const earlier = reply.line !== undefined && replies.get(reply.externalId);
        const retained = earlier ? { ...reply, line: earlier.line ?? 0 } : reply;
        replies.set(reply.externalId, report ? { ...retained, text: report } : retained);
      },
      onNativeReplyRejected: (externalId: string) => replies.delete(externalId),
      onNativeReplyPhase: (
        externalIds: readonly string[],
        phase: "commentary",
        toolUses: readonly Record<string, unknown>[],
      ) => {
        const sent = new Set(
          toolUses.map(({ name, input }) => {
            const args = asOptionalRecord(input) ?? {};
            const tool = typeof name === "string" ? stripOpenClawMcpToolPrefix(name) : "";
            return isMessagingToolSendAction(tool, args)
              ? extractCliMessagingContent(args, undefined).text?.trim()
              : undefined;
          }),
        );
        for (const id of externalIds) {
          const reply = replies.get(id);
          if (reply) {
            reply.phase = phase;
            if (sent.has(reply.text.trim())) {
              sentByTool.add(reply);
            }
          }
        }
        settle();
      },
      onNativeRepliesSettled: settle,
      saveUserMessage: (persist: () => Promise<unknown>) => {
        saveReplies();
        return turn.history.user(persist);
      },
    },
    persistFailed: (
      error: unknown,
      delivery?: Pick<CliOutput, "messagingToolSourceReplyPayloads">,
    ) => {
      const restart = readAgentRunAbortCause(runParams.abortSignal?.reason ?? error) === "restart";
      const remaining = restart ? new Map(replies) : replies;
      const parts: string[] = [];
      let native: CliNativeReply | undefined;
      if (restart && savesReplies && readPending) {
        for (const { text: visible, externalIds } of readPending()) {
          const text = visible ?? externalIds.map((id) => replies.get(id)?.text).join("");
          let offset = 0;
          for (const id of externalIds) {
            const reply = remaining.get(id);
            if (!reply) {
              continue;
            }
            const saved = turn.savedByReplyKey.get(cliNativeReplyKey(reply));
            const delivered =
              sentByTool.has(reply) &&
              delivery?.messagingToolSourceReplyPayloads?.some(
                (p) => p.text?.trim() === reply.text.trim(),
              );
            if (!saved) {
              remaining.delete(id);
            }
            if (!saved && !delivered) {
              if (text) {
                native = reply;
              }
              continue;
            }
            const covered = saved?.text ?? reply.text;
            if (text.startsWith(covered, offset)) {
              offset += covered.length;
            }
          }
          const rest = text.slice(offset).trim();
          if (rest) {
            parts.push(rest);
          }
        }
      }
      const text = parts.join("\n");
      return persistCliAssistantTranscript({
        runParams,
        turn,
        text: text && (formatReport?.(text) ?? text),
        modelId,
        stopReason: restart || isAbortError(error) ? "aborted" : "error",
        nativeIdentity:
          native && text
            ? { cliSessionId: native.cliSessionId, externalId: native.externalId }
            : undefined,
        nativeReplies: remaining.values(),
      });
    },
  };
}

export function buildCliHookAssistantMessage(params: {
  text: string;
  provider: string;
  model: string;
  usage?: CliUsage;
  stopReason: StopReason;
}): unknown {
  return {
    role: "assistant",
    content: [{ type: "text", text: params.text }],
    api: "responses",
    provider: params.provider,
    model: params.model,
    ...(params.usage ? { usage: params.usage } : {}),
    stopReason: params.stopReason,
    timestamp: Date.now(),
  };
}

type CliAgentEndHookParams = Parameters<typeof runAgentEndSideEffectsAsync>[0];

export async function runCliAgentEndHook(
  params: RunCliAgentParams,
  hookParams: CliAgentEndHookParams,
): Promise<void> {
  if (!params.messageChannel && !params.messageProvider) {
    await awaitAgentEndSideEffects(hookParams);
    return;
  }
  await runAgentEndSideEffectsAsync(hookParams);
}

export async function persistApprovedCliUserTurnTranscript(
  params: RunCliAgentParams,
): Promise<boolean> {
  const recorder = params.userTurnTranscriptRecorder;
  const reusingPersistedTurn = params.suppressNextUserMessagePersistence === true;
  if (!recorder || (reusingPersistedTurn && !recorder.hasPersisted())) {
    return recorder?.isBlocked() === true;
  }

  const persisted = await recorder.persistApproved({
    cwd: params.cwd ?? params.workspaceDir,
  });
  if (!persisted && !recorder.hasPersisted() && (await recorder.resolveMessage())) {
    recorder.markBlocked();
  }
  // A passing before_agent_run gate can defer the writer claim until this commit.
  adoptCommittedTranscriptTurnWriter(params.sessionEntry, persisted?.sessionEntry);
  const replayPrompt = params.imagePrompt ?? params.prompt;
  if (
    recorder.hasPersisted() &&
    !recorder.isBlocked() &&
    !reusingPersistedTurn &&
    recorder.getPersistedMessage?.()?.content !== replayPrompt
  ) {
    await recorder.captureModelPromptProjection?.(replayPrompt, () => {
      params.abortSignal?.throwIfAborted();
      params.assertCurrent?.();
    });
  }
  if (persisted && !reusingPersistedTurn) {
    void notifyCliUserMessagePersisted(params, persisted.message, "CLI user turn persistence");
  }
  return persisted !== undefined || recorder.hasPersisted() || recorder.isBlocked();
}

export async function buildCliAssistantTranscriptUsage(params: {
  runParams: Pick<RunCliAgentParams, "provider" | "config">;
  modelId: string;
  agentDir?: string;
  usage?: CliUsage;
  turnUsage?: CliUsage;
  childUsage?: Awaited<ReturnType<typeof readClaudeChildUsage>>;
}): Promise<{ usage: Usage; costUsd?: number }> {
  const reported = params.turnUsage ?? params.usage;
  const counters = buildCliTranscriptCounters(
    params.turnUsage ? resolveCliTranscriptUsage(params.usage, params.turnUsage) : reported,
  );
  const parentMeasured =
    reported && USAGE_COST_COMPONENTS.some((key) => reported[key] !== undefined);
  if (params.childUsage) {
    const pricing = await captureModelCostPricing(params.runParams.config, params.agentDir);
    const ratesFor = (model: string) => pricing.resolve(params.runParams.provider, model);
    const parentRates = ratesFor(params.modelId);
    const parentCost =
      parentMeasured && parentRates
        ? estimateTranscriptUsageCost(counters, parentRates)
        : undefined;
    if (parentCost) {
      counters.cost = parentCost;
    }
    let measured = parentCost !== undefined && parentCost.status !== "unavailable";
    let partial = params.childUsage.incomplete || !parentCost || parentCost.status !== undefined;
    counters.contextUsage ??= { state: "unavailable" };
    let unmeasured = unmeasuredCacheInput(counters);
    for (const { model, usage } of params.childUsage.calls) {
      counters.cacheTelemetry = mergeCacheTelemetry(counters, usage);
      unmeasured += unmeasuredCacheInput(usage);
      const rates = ratesFor(model);
      const cost = rates && estimateTranscriptUsageCost(usage, rates);
      for (const key of USAGE_COST_COMPONENTS) {
        counters[key] += usage[key] ?? 0;
        counters.totalTokens += usage[key] ?? 0;
        if (cost) {
          counters.cost[key] += cost[key];
        }
      }
      if (usage.cacheWrite1h) {
        counters.cacheWrite1h = (counters.cacheWrite1h ?? 0) + usage.cacheWrite1h;
      }
      if (cost) {
        measured ||= cost.status !== "unavailable";
        partial ||= cost.status !== undefined;
        counters.cost.total += cost.total;
      } else {
        partial = true;
      }
    }
    Object.assign(counters, cacheCoverageFields(counters, unmeasured));
    counters.cost.status = measured ? (partial ? "partial" : "complete") : "unavailable";
    return { usage: counters, ...(!partial ? { costUsd: counters.cost.total } : {}) };
  }
  if (!parentMeasured) {
    return { usage: counters };
  }
  const rates = await resolveModelCostConfig({
    provider: params.runParams.provider,
    model: params.modelId,
    config: params.runParams.config,
    agentDir: params.agentDir,
  });
  const cost = rates ? estimateTranscriptUsageCost(counters, rates) : undefined;
  return cost
    ? {
        usage: { ...counters, cost },
        ...(cost.status ? {} : { costUsd: cost.total }),
      }
    : { usage: counters };
}

function persistCliNativeReply(
  params: Pick<
    Parameters<typeof persistCliAssistantTranscript>[0],
    "runParams" | "turn" | "modelId" | "stopReason" | "contextHandoff"
  >,
  reply: CliNativeReply | CliPreToolText,
) {
  return persistCliAssistantTranscript({
    ...params,
    text: reply.text,
    ...("offset" in reply
      ? { narrationOffset: reply.offset }
      : {
          nativeIdentity: { cliSessionId: reply.cliSessionId, externalId: reply.externalId },
          interim: true as const,
          phase: reply.phase,
        }),
    tainted: reply.tainted,
    timestamp: reply.timestamp,
  });
}

export async function persistCliAssistantTranscript(params: {
  runParams: RunCliAgentParams;
  turn?: CliTurn;
  text: string;
  narrationOffset?: number;
  modelId: string;
  usage?: Usage;
  stopReason: StopReason;
  yielded?: true;
  nativeIdentity?: { cliSessionId: string; externalId: string };
  sourceReplyCheckpointKey?: string;
  interim?: true;
  phase?: "commentary";
  timestamp?: number;
  nativeReplies?: Iterable<CliNativeReply | CliPreToolText>;
  tainted?: boolean;
  /** The switch view this run's reseed was served; the final reply records it. */
  contextHandoff?: ContextHandoffRecord;
}): Promise<CliAssistantSave> {
  const { runParams, turn = createCliTurn(params.runParams) } = params;
  const finalReply =
    !params.interim &&
    params.nativeIdentity &&
    turn.savedByReplyKey.get(cliNativeReplyKey(params.nativeIdentity));
  const savedFinal =
    finalReply && finalReply.text.trimEnd() === params.text.trimEnd()
      ? await finalReply.save
      : undefined;
  let committedCheckpointId: string | undefined;
  const roomEvent = runParams.currentInboundEventKind === "room_event";
  const usageOnly = roomEvent || !params.text || savedFinal?.owned === true;
  const nativeMetadata = !usageOnly &&
    params.nativeIdentity && {
      importedFrom: "claude-cli",
      ...params.nativeIdentity,
    };
  if (!roomEvent && runParams.persistAssistantTranscript && runParams.sessionKey) {
    if (params.nativeIdentity && params.sourceReplyCheckpointKey) {
      try {
        const bound = await bindCliDeliveryMirrorCheckpoint(
          cliTurnScope(runParams),
          params.sourceReplyCheckpointKey,
          runParams.runId,
          params.nativeIdentity,
        );
        if (bound) {
          committedCheckpointId = params.nativeIdentity.externalId;
        }
      } catch (error) {
        log.warn(`CLI source reply checkpoint persistence failed: ${formatErrorMessage(error)}`);
      }
    }
    const finalNativeItem = params.nativeIdentity
      ? cliInterimAssistantItemId(runParams.runId, params.nativeIdentity)
      : undefined;
    for (const reply of params.nativeReplies ?? []) {
      if (
        !("offset" in reply) &&
        cliInterimAssistantItemId(runParams.runId, reply) === finalNativeItem
      ) {
        continue;
      }
      const { modelId, stopReason, contextHandoff } = params;
      await (("offset" in reply
        ? undefined
        : turn.savedByReplyKey.get(cliNativeReplyKey(reply))?.save) ??
        persistCliNativeReply({ runParams, turn, modelId, stopReason, contextHandoff }, reply));
    }
  }
  const admission = usageOnly
    ? runParams.userTurnTranscriptRecorder?.getAdmissionReceipt()
    : undefined;
  const noReply = {
    owned: roomEvent,
    committedCheckpointId,
    ...(admission ? { terminalAnchor: admission } : {}),
    ...savedFinal,
  };
  if (
    !runParams.persistAssistantTranscript ||
    !runParams.sessionKey ||
    (usageOnly && !params.usage?.totalTokens)
  ) {
    return noReply;
  }
  const idempotencyKey = usageOnly
    ? cliUsageItemId(runParams.runId)
    : params.narrationOffset !== undefined
      ? `${cliAssistantItemId(runParams.runId)}:narration:${params.narrationOffset}`
      : params.interim && params.nativeIdentity
        ? cliInterimAssistantItemId(runParams.runId, params.nativeIdentity)
        : cliAssistantItemId(runParams.runId);
  const narration =
    params.narrationOffset === undefined ? undefined : { endTurn: false, excludeFromContext: true };
  const receipt = usageOnly
    ? { ...noReply, cliUsageWrite: "recorded" as const }
    : { owned: true, idempotencyKey };
  const hidden = usageOnly || runParams.privateCompletion === true;
  const { agentId, sessionKey } = cliTurnScope(runParams);
  const prepare = (candidate: CliAssistantRow) => {
    const prepared = applyBeforeMessageWriteToAssistant({
      message: candidate,
      agentId,
      sessionKey,
      beforeMessageWrite: (write) => {
        let message = runAgentHarnessBeforeMessageWriteHook({
          ...write,
          message: projectAgentHarnessTranscriptMessageForDisplay({
            runId: runParams.runId,
            hidden,
            privateCompletion: runParams.privateCompletion,
            inputProvenance: runParams.inputProvenance,
            message: write.message,
          }),
          prepareAssistantTranscriptMessage: runParams.prepareAssistantTranscriptMessage,
        });
        if (message && narration) {
          const replacementText = extractAssistantTranscriptSourceText(message);
          const fallback =
            replacementText && replacementText !== params.text
              ? { source: "segment", itemId: idempotencyKey, replacementText }
              : undefined;
          message = Object.assign(
            {},
            message,
            narration,
            fallback && { openclawStreamFallback: fallback },
          );
        }
        return message
          ? projectAgentHarnessTranscriptMessageForDisplay({
              runId: runParams.runId,
              hidden,
              privateCompletion: runParams.privateCompletion,
              inputProvenance: runParams.inputProvenance,
              message,
            })
          : null;
      },
    });
    return prepared && Object.assign(prepared, { idempotencyKey });
  };
  try {
    const message: CliAssistantRow = {
      idempotencyKey,
      ...(nativeMetadata || params.contextHandoff || params.tainted
        ? {
            __openclaw: {
              ...nativeMetadata,
              ...(params.contextHandoff && { contextHandoff: params.contextHandoff }),
              ...(params.tainted && { turnTainted: true }),
            },
          }
        : {}),
      ...narration,
      ...buildAssistantMessage({
        model: {
          api: "cli",
          provider: runParams.provider,
          id: params.modelId,
        },
        content: usageOnly
          ? []
          : [
              {
                type: "text",
                text: params.text,
                ...((narration || params.phase) &&
                  params.stopReason === "stop" && {
                    textSignature: JSON.stringify({
                      v: 1,
                      id: idempotencyKey,
                      phase: "commentary",
                    }),
                  }),
              },
            ],
        stopReason: params.stopReason,
        usage: params.usage ?? buildUsageWithNoCost({}),
        timestamp: params.timestamp,
      }),
      ...(!usageOnly && params.yielded && params.stopReason === "stop"
        ? {
            openclawStreamFallback: {
              replacementText: params.text,
              source: "segment",
              itemId: runParams.runId,
            },
          }
        : {}),
    };
    const [result] = await turn.history.append([message], { prepare });
    if (!result) {
      log.warn("CLI assistant transcript persistence skipped: blocked by before_message_write");
      return usageOnly ? { ...noReply, cliUsageWrite: "blocked" } : { owned: true };
    }
    return {
      ...receipt,
      ...(!usageOnly && result.anchor ? { terminalAnchor: result.anchor } : {}),
    };
  } catch (error) {
    log.warn(`CLI assistant transcript persistence failed: ${formatErrorMessage(error)}`);
    const rebound = error instanceof Error && error.cause === "session-rebound";
    return !usageOnly && rebound ? { owned: true } : noReply;
  }
}

async function notifyCliUserMessagePersisted(
  params: RunCliAgentParams,
  message: Extract<AgentMessage, { role: "user" }>,
  context: string,
): Promise<void> {
  try {
    await Promise.resolve(params.onUserMessagePersisted?.(message));
  } catch (err) {
    log.warn(`${context} notification failed: ${formatErrorMessage(err)}`);
  }
}

export async function persistCliRunBlock(
  params: RunCliAgentParams,
  block: { message: string; pluginId: string },
): Promise<void> {
  const redactedUserMessage = buildAgentRunBlockedUserMessage(params.runId, {
    message: block.message,
    blockedBy: block.pluginId,
  });
  try {
    const persisted = await params.userTurnTranscriptRecorder?.persistBlocked(redactedUserMessage);
    if (persisted) {
      await notifyCliUserMessagePersisted(
        params,
        persisted.message,
        "before_agent_run block user-turn persistence",
      );
      return;
    }
  } catch (err) {
    log.warn(
      `before_agent_run block: failed to persist canonical CLI user message: ${formatErrorMessage(
        err,
      )}`,
    );
  }

  try {
    const sessionManager = params.sessionManager;
    if (!sessionManager) {
      await createSessionTurnHistory({
        ...cliTurnScope(params),
        ...params.sessionTarget,
        source: params.assertCurrent,
      }).append([redactedUserMessage]);
      return;
    }
    const target = sessionManager.getSessionTarget();
    const assertOwnedWrite = target ? captureOwnedTranscriptWriteAssertion(target) : undefined;
    const assertCurrent = () => assertOwnedWrite?.();
    const append = () =>
      withSessionManagerWrite(sessionManager, async () => {
        assertCurrent();
        await sessionManager.appendMessageAsync(redactedUserMessage);
      });
    await (target ? withSessionTranscriptWriteAssertion(target, assertCurrent, append) : append());
  } catch (err) {
    log.warn(
      `before_agent_run block: failed to persist redacted CLI user message: ${formatErrorMessage(
        err,
      )}`,
    );
  }
}

export async function finalizeCliContextEngineTurn(params: {
  context: PreparedCliRunContext;
  historyMessages: AgentMessage[];
  assistantText: string;
  terminalAnchor?: import("../../config/sessions/session-accessor.js").TranscriptEntryAnchor;
  output: CliOutput;
}): Promise<void> {
  const { context } = params;
  if (!context.contextEngine) {
    return;
  }

  const { params: runParams } = context;
  const admission = runParams.userTurnTranscriptRecorder?.getAdmissionReceipt();
  if (runParams.onContextEngineTurnCandidate) {
    if (admission && params.terminalAnchor) {
      runParams.onContextEngineTurnCandidate({
        boundary: { admission, terminal: params.terminalAnchor },
        sessionIdUsed: runParams.sessionId,
        sessionKey: runParams.sessionKey,
        sessionTarget: runParams.sessionTarget,
        promptError: false,
        aborted:
          params.output.terminalInterruption !== undefined ||
          runParams.abortSignal?.aborted === true,
        yieldAborted: false,
        runtimeContext: {
          provider: runParams.modelProvider ?? runParams.provider,
          modelId: context.modelId,
          modelContextWindow: runParams.modelContextWindow,
          tokenBudget: context.contextWindowInfo?.tokens,
        },
      });
    }
  } else {
    const prePromptMessages = params.historyMessages;
    const turnMessages: AgentMessage[] = [];
    if (context.contextEngineTurnPrompt) {
      turnMessages.push(buildCliHookUserMessage(context.contextEngineTurnPrompt));
    }
    if (params.assistantText) {
      turnMessages.push(
        buildCliHookAssistantMessage({
          text: params.assistantText,
          provider: runParams.provider,
          model: context.modelId,
          usage: params.output.usage,
          stopReason: resolveCliAssistantStopReason(params.output),
        }) as AgentMessage,
      );
    }

    const contextEngineHostSupport = buildGenericCliContextEngineHostSupport({
      backendId: context.backendResolved.id,
    });
    await finalizeHarnessContextEngineTurn({
      contextEngine: context.contextEngine,
      promptError: false,
      aborted:
        params.output.terminalInterruption !== undefined || runParams.abortSignal?.aborted === true,
      yieldAborted: false,
      sessionIdUsed: runParams.sessionId,
      sessionKey: runParams.sessionKey,
      sessionTarget: runParams.sessionTarget,
      sessionFile: runParams.sessionFile,
      messagesSnapshot: [...prePromptMessages, ...turnMessages],
      prePromptMessageCount: prePromptMessages.length,
      sessionManager: runParams.sessionManager,
      config: context.contextEngineConfig,
      contextEngineHostSupport,
      providerId: runParams.provider,
      modelId: context.modelId,
      runMaintenance: async (maintenanceParams) =>
        await runHarnessContextEngineMaintenance({
          ...maintenanceParams,
          onDeferredMaintenance: context.deferContextEngineDisposalUntil,
          withSessionManagerRewriteLock: async (operation) => await operation(),
        }),
      warn: (message) => log.warn(message),
    });
  }
}
