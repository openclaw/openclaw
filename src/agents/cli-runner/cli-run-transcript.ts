import { cloneEnvWithPlatformSemantics } from "../../config/config-env-vars.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  appendTranscriptMessage,
  patchSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { retainPreparedSessionEntryPredicate } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { resolveSqliteSessionKey } from "../../config/sessions/session-accessor.sqlite-scope-helpers.js";
import type {
  SessionTranscriptReadScope,
  SessionTranscriptRuntimeTarget,
} from "../../config/sessions/session-accessor.types.js";
import { acquireSessionActorStorage } from "../../config/sessions/session-actor-storage-acquisition.js";
import {
  captureSessionActorStorageOwner,
  getSessionActorStorageBinding,
  runWithSessionActorStorage,
} from "../../config/sessions/session-actor-storage-binding.js";
import { withSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { CapturedSessionEntryReadSource } from "../../config/sessions/session-entry-read-source.types.js";
import { bindCliDeliveryMirrorCheckpoint } from "../../config/sessions/session-message-rewrite.js";
import { resolvePersistedSessionStoreOwnerForTarget } from "../../config/sessions/session-store-owner.js";
import { adoptCommittedTranscriptTurnWriter } from "../../config/sessions/session-transcript-turn-state.js";
import {
  captureOwnedTranscriptWriteAssertion,
  SessionTranscriptWriterClaimReboundError,
  getOwnedSessionTranscriptWriterFence,
  withSessionTranscriptWriteAssertion,
} from "../../config/sessions/transcript-write-context.js";
import { appendExactAssistantMessageToSessionTranscript } from "../../config/sessions/transcript.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { resolveStateDir } from "../../config/state-dir.js";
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
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { extractAssistantTranscriptSourceText } from "../../shared/chat-message-content.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import type {
  CliNativeReply,
  CliOutput,
  CliPreToolText,
  CliUsage,
} from "../cli-output-contracts.js";
import { buildCliTranscriptCounters, resolveCliTranscriptUsage } from "../cli-transcript-usage.js";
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
import type { AgentMessage } from "../runtime/index.js";
import { withSessionManagerWrite } from "../sessions/session-manager-write-admission.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../stream-message-shared.js";
import {
  cacheCoverageFields,
  mergeCacheTelemetry,
  unmeasuredCacheInput,
  USAGE_COST_COMPONENTS,
} from "../usage.js";
import {
  cliAssistantItemId,
  cliInterimAssistantItemId,
  cliUsageItemId,
} from "./assistant-identity.js";
import type { readClaudeChildUsage } from "./claude-child-usage.js";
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

export function collectCliNativeReplies(
  runParams: RunCliAgentParams,
  modelId: string,
  formatReport?: (text: string) => string | undefined,
  contextHandoff?: ContextHandoffRecord,
) {
  const replies = new Map<string, CliNativeReply>();
  const flushed = new Map<string, CliNativeReply>();
  let flushing: Promise<unknown> | undefined;
  return {
    replies,
    flushed,
    waitForFlushes: () => flushing,
    callbacks: {
      onNativeReply: (reply: CliNativeReply) => {
        const report = formatReport?.(reply.text);
        const earlier = reply.line !== undefined && replies.get(reply.externalId);
        const retained = earlier ? { ...reply, line: earlier.line ?? 0 } : reply;
        replies.set(reply.externalId, report ? { ...retained, text: report } : retained);
      },
      onNativeReplyRejected: (externalId: string) => replies.delete(externalId),
      onNativeReplyPhase: (externalIds: readonly string[], phase: "commentary") => {
        for (const id of externalIds) {
          const reply = replies.get(id);
          if (reply) {
            reply.phase = phase;
          }
        }
      },
      capturePreSteerReplies: () => [...replies.keys()],
      flushNativeRepliesBeforeSteer: async (
        mirrored?: ReadonlySet<string | undefined>,
        replyIds?: readonly string[],
      ): Promise<readonly string[]> => {
        const ids = replyIds ?? [...replies.keys()];
        const candidateIds: string[] = [];
        const pending: CliNativeReply[] = [];
        for (const id of ids) {
          const reply = replies.get(id);
          if (!reply) {
            continue;
          }
          candidateIds.push(id);
          if (mirrored?.has(reply.text.trim())) {
            flushed.set(id, reply);
            replies.delete(id);
          } else {
            pending.push(reply);
          }
        }
        const collectSettled = () => {
          const settledIds: string[] = [];
          for (const id of candidateIds) {
            if (!flushed.has(id)) {
              break;
            }
            settledIds.push(id);
          }
          return settledIds;
        };
        if (
          !pending.length ||
          runParams.currentInboundEventKind === "room_event" ||
          !runParams.persistAssistantTranscript ||
          !runParams.sessionKey
        ) {
          return collectSettled();
        }
        const persistOrdered = async (batch: readonly CliNativeReply[]) => {
          const result = await persistCliAssistantTranscript({
            runParams,
            text: "",
            modelId,
            stopReason: "stop",
            nativeReplies: batch,
            stopOnUnsettledReply: true,
            contextHandoff,
          });
          const settled = new Set(result.settledNativeExternalIds);
          const remaining: CliNativeReply[] = [];
          for (const reply of batch) {
            if (settled.has(reply.externalId)) {
              flushed.set(reply.externalId, reply);
              if (replies.get(reply.externalId) === reply) {
                replies.delete(reply.externalId);
              }
            } else {
              remaining.push(reply);
            }
          }
          return remaining;
        };
        const save = (async () => {
          let remaining = await persistOrdered(pending);
          if (remaining.length) {
            remaining = await persistOrdered(remaining);
          }
          if (remaining.length) {
            log.warn(
              `Pre-steer assistant flush left unsettled replies: ${remaining.map((r) => r.externalId).join(", ")}`,
            );
          }
          return collectSettled();
        })();
        flushing = save.catch(() => undefined);
        return save;
      },
    },
    persistFailed: async (error: unknown) => {
      await flushing;
      return persistCliAssistantTranscript({
        runParams,
        text: "",
        modelId,
        stopReason: isAbortError(error) ? "aborted" : "error",
        nativeReplies: replies.values(),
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

export async function persistCliAssistantTranscript(params: {
  runParams: RunCliAgentParams;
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
  stopOnUnsettledReply?: boolean;
  tainted?: boolean;
  /** The switch view this run's reseed was served; the final reply records it. */
  contextHandoff?: ContextHandoffRecord;
}): Promise<{
  owned: boolean;
  cliUsageWrite?: EmbeddedAgentMeta["cliUsageWrite"];
  idempotencyKey?: string;
  committedCheckpointId?: string;
  settledNativeExternalIds?: string[];
  terminalAnchor?: import("../../config/sessions/session-accessor.js").TranscriptEntryAnchor;
}> {
  const { runParams } = params;
  const writeTarget = {
    agentId: runParams.agentId,
    storePath: runParams.storePath ?? runParams.sessionTarget?.storePath,
    expectedLifecycleRevision: runParams.expectedLifecycleRevision,
    expectedWriterRunId: runParams.expectedWriterRunId,
  };
  let committedCheckpointId: string | undefined;
  const settledNativeExternalIds: string[] = [];
  const roomEvent = runParams.currentInboundEventKind === "room_event";
  const usageOnly = roomEvent || !params.text;
  const nativeMetadata = !usageOnly &&
    params.nativeIdentity && {
      importedFrom: "claude-cli",
      ...params.nativeIdentity,
    };
  if (!roomEvent && runParams.persistAssistantTranscript && runParams.sessionKey) {
    if (params.nativeIdentity && params.sourceReplyCheckpointKey) {
      try {
        const bound = await bindCliDeliveryMirrorCheckpoint(
          { ...writeTarget, sessionKey: runParams.sessionKey, sessionId: runParams.sessionId },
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
      const child = await persistCliAssistantTranscript({
        runParams,
        text: reply.text,
        modelId: params.modelId,
        ...("offset" in reply
          ? { narrationOffset: reply.offset }
          : {
              nativeIdentity: { cliSessionId: reply.cliSessionId, externalId: reply.externalId },
              interim: true as const,
              phase: reply.phase,
            }),
        tainted: reply.tainted,
        stopReason: params.stopReason,
        timestamp: reply.timestamp,
        contextHandoff: params.contextHandoff,
      });
      if (!child.owned) {
        if (params.stopOnUnsettledReply) {
          break;
        }
        continue;
      }
      if (!("offset" in reply)) {
        settledNativeExternalIds.push(reply.externalId);
      }
    }
  }
  const admission = usageOnly
    ? runParams.userTurnTranscriptRecorder?.getAdmissionReceipt()
    : undefined;
  const noReply = {
    owned: roomEvent,
    committedCheckpointId,
    ...(settledNativeExternalIds.length ? { settledNativeExternalIds } : {}),
    ...(admission ? { terminalAnchor: admission } : {}),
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
  let committed = false;
  try {
    const result = await appendExactAssistantMessageToSessionTranscript({
      ...writeTarget,
      sessionKey: runParams.sessionKey,
      expectedSessionId: runParams.sessionId,
      idempotencyKey,
      runId: runParams.runId,
      config: runParams.config,
      onMessageCommitted: () => {
        committed = true;
      },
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
      message: {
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
      },
    });
    if (!result.ok) {
      log.warn(`CLI assistant transcript persistence skipped: ${result.reason}`);
      if (usageOnly && result.code === "blocked") {
        return { ...noReply, cliUsageWrite: "blocked" };
      }
      return usageOnly
        ? noReply
        : { owned: result.code === "blocked" || result.code === "session-rebound" };
    }
    return {
      ...receipt,
      ...(!usageOnly && result.anchor ? { terminalAnchor: result.anchor } : {}),
    };
  } catch (error) {
    log.warn(`CLI assistant transcript persistence failed: ${formatErrorMessage(error)}`);
    return committed ? receipt : noReply;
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

async function prepareCliBlockFallbackWrite(
  target: SessionTranscriptRuntimeTarget,
  expectedEntry: InternalSessionEntry,
  committedSource: CapturedSessionEntryReadSource | undefined,
) {
  const identity = { ...target };
  const memory = getSessionActorStorageBinding(identity);
  const env = cloneEnvWithPlatformSemantics(process.env);
  env.OPENCLAW_STATE_DIR = resolveStateDir(env);
  const readScope = { ...identity, env } satisfies SessionTranscriptReadScope;
  const assertOwnedWrite = captureOwnedTranscriptWriteAssertion(identity);
  const fence = getOwnedSessionTranscriptWriterFence({
    sessionKey: identity.sessionKey,
    sessionTarget: identity,
  });
  if (memory) {
    const assertCurrent = () => {
      assertOwnedWrite();
      const current = memory.actor.snapshot(memory.authority)?.entry;
      if (
        !current ||
        current.sessionId !== identity.sessionId ||
        current.lifecycleRevision !== expectedEntry.lifecycleRevision ||
        current.activeWriterRunId !== expectedEntry.activeWriterRunId ||
        (fence?.expectedLifecycleRevision !== undefined &&
          current.lifecycleRevision !== fence.expectedLifecycleRevision) ||
        (fence?.expectedWriterRunId !== undefined &&
          current.activeWriterRunId !== fence.expectedWriterRunId)
      ) {
        throw new SessionTranscriptWriterClaimReboundError();
      }
    };
    return { readScope: { ...identity, storePath: memory.path }, assertCurrent, release() {} };
  }
  const retainWrite = (source: CapturedSessionEntryReadSource, captured: InternalSessionEntry) => {
    const { databaseIdentity } = source;
    if (typeof databaseIdentity !== "string") {
      throw new SessionTranscriptWriterClaimReboundError();
    }
    const { lifecycleRevision, activeWriterRunId } = expectedEntry;
    const matches = (current: InternalSessionEntry | undefined) =>
      current?.sessionId === identity.sessionId &&
      current.lifecycleRevision === lifecycleRevision &&
      current.activeWriterRunId === activeWriterRunId &&
      (fence?.expectedLifecycleRevision === undefined ||
        current.lifecycleRevision === fence.expectedLifecycleRevision) &&
      (fence?.expectedWriterRunId === undefined ||
        current.activeWriterRunId === fence.expectedWriterRunId);
    if (!matches(captured)) {
      throw new SessionTranscriptWriterClaimReboundError();
    }
    const retained = retainPreparedSessionEntryPredicate({
      databaseIdentity: `file:${databaseIdentity}`,
      sessionKey: resolveSqliteSessionKey(identity.sessionKey, identity.agentId),
      entry: captured,
      matches: (_before, current) => matches(current),
    });
    return {
      readScope,
      assertCurrent() {
        assertOwnedWrite();
        if (!retained.isCurrent()) {
          throw new SessionTranscriptWriterClaimReboundError();
        }
      },
      release: retained.release,
    };
  };
  if (committedSource) {
    return retainWrite(committedSource, expectedEntry);
  }
  let write: ReturnType<typeof retainWrite> | undefined;
  try {
    return await withSessionEntryReadOnlyInWorker(
      readScope,
      assertOwnedWrite,
      async (read, owner) => {
        if (!read.ok) {
          throw read.error;
        }
        if (!read.value || !owner.source) {
          throw new SessionTranscriptWriterClaimReboundError();
        }
        write = retainWrite(owner.source, read.value);
        return write;
      },
    );
  } catch (error) {
    write?.release();
    throw error;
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
      const sessionKey = params.sessionKey?.trim() || params.sessionId;
      const targetAgentId = params.sessionTarget?.agentId;
      const targetStorePath = params.sessionTarget?.storePath;
      const targetStoreOwner = resolvePersistedSessionStoreOwnerForTarget({
        config: params.config ?? {},
        sessionKey,
        storePath: targetStorePath,
      });
      const explicitAlternateStoreAgentId =
        targetAgentId &&
        targetStorePath &&
        !parseAgentSessionKey(sessionKey)?.agentId &&
        targetStoreOwner.kind === "none"
          ? targetAgentId
          : undefined;
      const agentId =
        explicitAlternateStoreAgentId ??
        resolveSessionAgentId({
          agentId: targetAgentId ?? params.agentId,
          config: params.config,
          sessionKey,
        });
      const assertCallerCurrent = () => {
        params.abortSignal?.throwIfAborted();
        params.assertCurrent?.();
      };
      const memorySource = captureSessionActorStorageOwner(
        { sessionKey, agentId, storePath: targetStorePath ?? params.storePath },
        { assertCurrent: assertCallerCurrent, authorize() {} },
      );
      const sessionTarget = {
        ...(params.sessionTarget ?? {
          agentId,
          sessionId: params.sessionId,
          sessionKey,
          storePath:
            params.storePath ??
            memorySource?.path ??
            resolveSessionStorePathCore(params.config?.session?.store, {
              agentId,
            }),
        }),
      };
      const memory = memorySource
        ? await acquireSessionActorStorage(sessionTarget, {
            create: !params.sessionEntry,
            lifetime: { assertCurrent: assertCallerCurrent, assertReadable: assertCallerCurrent },
            authority: { assertCurrent: assertCallerCurrent, authorize() {} },
          })
        : undefined;
      if (memorySource && !memory) {
        return;
      }
      const persist = async () => {
        let committedSource: CapturedSessionEntryReadSource | undefined;
        const persistedEntry = await patchSessionEntryCore(
          sessionTarget,
          (entry, patchContext) => {
            if (patchContext.existingEntry && entry.sessionId !== sessionTarget.sessionId) {
              return null;
            }
            return {
              sessionId: sessionTarget.sessionId,
              updatedAt: Date.now(),
            };
          },
          {
            fallbackEntry: params.sessionEntry
              ? undefined
              : { sessionId: sessionTarget.sessionId, updatedAt: Date.now() },
            skipMaintenance: true,
            onCommittedSource: (source) => {
              committedSource = source;
            },
          },
        );
        if (persistedEntry?.sessionId !== sessionTarget.sessionId) {
          return;
        }
        const write = await prepareCliBlockFallbackWrite(
          sessionTarget,
          persistedEntry,
          committedSource,
        );
        using _ = { [Symbol.dispose]: write.release };
        if (!memory) {
          const { restoreSessionColdTranscript } =
            await import("../../config/sessions/session-cold-storage.js");
          await restoreSessionColdTranscript(write.readScope, write.assertCurrent);
        }
        await withSessionTranscriptWriteAssertion(write.readScope, write.assertCurrent, () =>
          appendTranscriptMessage(write.readScope, { message: redactedUserMessage }),
        );
      };
      try {
        await (memory ? runWithSessionActorStorage(memory, persist) : persist());
      } finally {
        await memory?.actor.release();
      }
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
