import { cloneEnvWithPlatformSemantics } from "../../config/config-env-vars.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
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
import { resolvePersistedSessionStoreOwnerForTarget } from "../../config/sessions/session-store-owner.js";
import { withSessionTranscriptHydrationCaller } from "../../config/sessions/session-transcript-hydration-caller.js";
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
import { resolveModelCostConfig } from "../../model-catalog/usage-pricing.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import type { CliNativeReply, CliOutput, CliUsage } from "../cli-output-contracts.js";
import { resolveCliTranscriptUsage, type CliTranscriptUsage } from "../cli-transcript-usage.js";
import {
  awaitAgentEndSideEffects,
  runAgentEndSideEffectsAsync,
} from "../harness/agent-end-side-effects.js";
import { buildAgentRunBlockedUserMessage } from "../harness/before-agent-run.js";
import {
  finalizeHarnessContextEngineTurn,
  runHarnessContextEngineMaintenance,
} from "../harness/context-engine-lifecycle.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../harness/hook-helpers.js";
import { projectAgentHarnessTranscriptMessageForDisplay } from "../harness/transcript-visibility.js";
import type { AgentMessage } from "../runtime/index.js";
import { withSessionManagerWrite } from "../sessions/session-manager-write-admission.js";
import { SessionManager } from "../sessions/session-manager.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../stream-message-shared.js";
import {
  cliAssistantItemId,
  cliInterimAssistantItemId,
  cliTurnUsageItemId,
} from "./assistant-identity.js";
import type { PreparedCliRunContext, RunCliAgentParams } from "./types.js";

const log = createSubsystemLogger("agents/cli-runner");

export function buildCliHookUserMessage(prompt: string): Extract<AgentMessage, { role: "user" }> {
  return {
    role: "user",
    content: prompt,
    timestamp: Date.now(),
  };
}

/** Interrupted turns persist as aborted so replayed history never treats partial text as complete. */
export function resolveCliAssistantStopReason(output: CliOutput): StopReason {
  return output.terminalInterruption ? "aborted" : "stop";
}

/**
 * Claude saves each completed text record as its own native row. Each keeps a canonical row
 * by that identity, so history retains it after the native session rotates. The run row holds
 * the final message, or only text an interruption cut off before any native record held it.
 */
export function resolveCliAssistantRows(params: {
  output: CliOutput;
  finalMessageText?: string;
  cliSessionId?: string;
  nativeReplies: Iterable<CliNativeReply>;
  sourceReplyWasDelivered: boolean;
}): {
  text: string;
  nativeIdentity?: Pick<CliNativeReply, "cliSessionId" | "externalId">;
  nativeReplies: CliNativeReply[];
} {
  const { output } = params;
  // A paused turn keeps its progress row. Dispatch owns source-reply mirrors.
  const mirrored = new Set(output.messagingToolSourceReplyPayloads?.map((p) => p.text?.trim()));
  const replies = output.yielded
    ? []
    : [...params.nativeReplies].filter((reply) => !mirrored.has(reply.text.trim()));
  const terminal =
    !output.yielded &&
    !output.terminalInterruption &&
    output.resumeCheckpointId &&
    params.cliSessionId &&
    params.finalMessageText
      ? {
          text: params.finalMessageText,
          cliSessionId: params.cliSessionId,
          externalId: output.resumeCheckpointId,
        }
      : !params.sourceReplyWasDelivered && !output.pendingNativeText
        ? replies.at(-1)
        : undefined;
  return {
    // Dispatch owns source-reply transcript mirrors and their idempotency keys.
    text: params.sourceReplyWasDelivered
      ? ""
      : (terminal?.text ?? (replies.length ? (output.pendingNativeText ?? "") : output.text)),
    ...(terminal
      ? { nativeIdentity: { cliSessionId: terminal.cliSessionId, externalId: terminal.externalId } }
      : {}),
    nativeReplies: replies,
  };
}

/** One attempt's completed Claude text records; a failed attempt still keeps them. */
export function collectCliNativeReplies(runParams: RunCliAgentParams, modelId: string) {
  const replies = new Map<string, CliNativeReply>();
  return {
    replies,
    add: (reply: CliNativeReply) => {
      replies.set(reply.externalId, reply);
    },
    persistFailed: (error: unknown) =>
      persistCliAssistantTranscript({
        runParams,
        text: "",
        modelId,
        stopReason: isAbortError(error) ? "aborted" : "error",
        nativeReplies: replies.values(),
      }),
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
    // A prepared user row can be rejected by before_message_write. Preserve
    // that terminal decision so outer transcript mirrors do not retry it.
    recorder.markBlocked();
  }
  if (persisted && !reusingPersistedTurn) {
    void notifyCliUserMessagePersisted(params, persisted.message, "CLI user turn persistence");
  }
  return persisted !== undefined || recorder.hasPersisted() || recorder.isBlocked();
}

/**
 * Only a backend that reports its turn total separately from the latest call gets a context
 * marker. Other backends keep unmarked counters, which context readers do not treat as fresh.
 * The counters carry the backend model's API-rate cost (via its `priceAs` provider), so a
 * subscription turn records what the API would charge instead of a $0 placeholder.
 */
export async function buildCliAssistantTranscriptUsage(params: {
  runParams: Pick<RunCliAgentParams, "provider" | "config">;
  modelId: string;
  agentDir?: string;
  /** Latest model-call usage. */
  usage?: CliUsage;
  /** Terminal whole-turn usage, when the backend reports it separately from the latest call. */
  turnUsage?: CliUsage;
}): Promise<{ usage: Usage; costUsd?: number }> {
  const counters = buildCliTranscriptCounters(params.usage, params.turnUsage);
  // Text-output backends report no counters; their zero placeholders measure nothing.
  const reported = params.turnUsage ?? params.usage;
  if (
    !reported ||
    [reported.input, reported.output, reported.cacheRead, reported.cacheWrite].every(
      (count) => count === undefined,
    )
  ) {
    return { usage: counters };
  }
  const rates = await resolveModelCostConfig({
    provider: params.runParams.provider,
    model: params.modelId,
    config: params.runParams.config,
    agentDir: params.agentDir,
  });
  const cost = rates ? estimateTranscriptUsageCost(counters, rates) : undefined;
  return cost ? { usage: { ...counters, cost }, costUsd: cost.total } : { usage: counters };
}

function buildCliTranscriptCounters(
  lastCallUsage: CliUsage | undefined,
  turnUsage: CliUsage | undefined,
): Usage {
  const usage: CliTranscriptUsage | undefined = turnUsage
    ? resolveCliTranscriptUsage(lastCallUsage, turnUsage)
    : lastCallUsage;
  const counters = buildUsageWithNoCost({
    input: usage?.input,
    output: usage?.output,
    cacheRead: usage?.cacheRead,
    cacheWrite: usage?.cacheWrite,
    totalTokens: usage?.total,
  });
  if (usage?.cacheWrite1h) {
    counters.cacheWrite1h = usage.cacheWrite1h;
  }
  return usage?.contextUsage ? { ...counters, contextUsage: usage.contextUsage } : counters;
}

function hasMeasuredUsage(usage: Usage | undefined): usage is Usage {
  return Boolean(
    usage &&
    [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].some((count) => count > 0),
  );
}

/**
 * Keeps the turn's usage when no answer row is written: a message-tool reply already owns the
 * visible answer, and the CLI reports its token total only once, at the end of the turn. The row
 * has no content and stays out of chat display. It matches the command fallback's usage row and
 * key, and returns true once the row exists so that fallback skips its own write.
 */
async function persistCliTurnUsageWithoutReply(params: {
  runParams: RunCliAgentParams;
  modelId: string;
  usage?: Usage;
}): Promise<boolean> {
  const { runParams, usage } = params;
  if (!hasMeasuredUsage(usage) || !runParams.persistAssistantTranscript || !runParams.sessionKey) {
    return false;
  }
  const hide = <T extends AgentMessage>(message: T): T =>
    projectAgentHarnessTranscriptMessageForDisplay({
      runId: runParams.runId,
      hidden: true,
      message,
    });
  try {
    const result = await appendExactAssistantMessageToSessionTranscript({
      sessionKey: runParams.sessionKey,
      agentId: runParams.agentId,
      expectedSessionId: runParams.sessionId,
      ...(runParams.expectedLifecycleRevision !== undefined
        ? { expectedLifecycleRevision: runParams.expectedLifecycleRevision }
        : {}),
      ...(runParams.expectedWriterRunId !== undefined
        ? { expectedWriterRunId: runParams.expectedWriterRunId }
        : {}),
      storePath: runParams.storePath,
      idempotencyKey: cliTurnUsageItemId(runParams.runId),
      runId: runParams.runId,
      config: runParams.config,
      beforeMessageWrite: (write) => {
        const message = runAgentHarnessBeforeMessageWriteHook({
          ...write,
          message: hide(write.message),
        });
        return message ? hide(message) : null;
      },
      message: buildAssistantMessage({
        model: { api: "cli", provider: runParams.provider, id: params.modelId },
        content: [],
        stopReason: "stop",
        usage,
      }),
    });
    if (!result.ok) {
      log.warn(`CLI turn usage persistence skipped: ${result.reason}`);
      return false;
    }
    log.debug(`CLI run ${runParams.runId} recorded turn usage without an assistant reply row`);
    return true;
  } catch (error) {
    log.warn(`CLI turn usage persistence failed: ${formatErrorMessage(error)}`);
    return false;
  }
}

export async function persistCliAssistantTranscript(params: {
  runParams: RunCliAgentParams;
  text: string;
  modelId: string;
  /** Priced turn counters from `buildCliAssistantTranscriptUsage`. */
  usage?: Usage;
  stopReason: StopReason;
  yielded?: true;
  /** The native Claude row this message mirrors; the history merge joins them by it. */
  nativeIdentity?: { cliSessionId: string; externalId: string };
  /** Held answers commit before the final run-owned row and retain their own retry identity. */
  interim?: true;
  /** When the native record was written; it orders this row among native tool records. */
  timestamp?: number;
  /** Completed native text records; each gets its own native-keyed row, final excluded. */
  nativeReplies?: Iterable<CliNativeReply>;
}): Promise<{
  owned: boolean;
  idempotencyKey?: string;
  /** The turn's usage row exists; the visible answer is still owned by the delivered reply. */
  turnUsagePersisted?: true;
  terminalAnchor?: import("../../config/sessions/session-accessor.js").TranscriptEntryAnchor;
}> {
  const { runParams } = params;
  if (
    runParams.currentInboundEventKind !== "room_event" &&
    runParams.persistAssistantTranscript &&
    runParams.sessionKey
  ) {
    // Deduplicate the final answer by its transcript item key, not a session admission pin.
    const finalNativeItem = params.nativeIdentity
      ? cliInterimAssistantItemId(runParams.runId, params.nativeIdentity)
      : undefined;
    for (const reply of params.nativeReplies ?? []) {
      if (cliInterimAssistantItemId(runParams.runId, reply) === finalNativeItem) {
        continue;
      }
      await persistCliAssistantTranscript({
        runParams,
        text: reply.text,
        modelId: params.modelId,
        nativeIdentity: { cliSessionId: reply.cliSessionId, externalId: reply.externalId },
        interim: true,
        stopReason: params.stopReason,
        timestamp: reply.timestamp,
      });
    }
  }
  if (runParams.currentInboundEventKind === "room_event" || !params.text) {
    const turnUsagePersisted =
      runParams.currentInboundEventKind !== "room_event" &&
      !params.interim &&
      (await persistCliTurnUsageWithoutReply(params));
    const admission = runParams.userTurnTranscriptRecorder?.getAdmissionReceipt();
    return {
      owned: runParams.currentInboundEventKind === "room_event",
      ...(turnUsagePersisted ? { turnUsagePersisted: true as const } : {}),
      ...(admission ? { terminalAnchor: admission } : {}),
    };
  }
  if (!runParams.persistAssistantTranscript || !runParams.sessionKey) {
    return { owned: false };
  }
  const idempotencyKey =
    params.interim && params.nativeIdentity
      ? cliInterimAssistantItemId(runParams.runId, params.nativeIdentity)
      : cliAssistantItemId(runParams.runId);
  let committed = false;
  try {
    const result = await appendExactAssistantMessageToSessionTranscript({
      sessionKey: runParams.sessionKey,
      agentId: runParams.agentId,
      expectedSessionId: runParams.sessionId,
      ...(runParams.expectedLifecycleRevision !== undefined
        ? { expectedLifecycleRevision: runParams.expectedLifecycleRevision }
        : {}),
      ...(runParams.expectedWriterRunId !== undefined
        ? { expectedWriterRunId: runParams.expectedWriterRunId }
        : {}),
      storePath: runParams.storePath,
      idempotencyKey,
      runId: runParams.runId,
      config: runParams.config,
      onMessageCommitted: () => {
        committed = true;
      },
      beforeMessageWrite: (write) => {
        const message = runAgentHarnessBeforeMessageWriteHook({
          ...write,
          message: projectAgentHarnessTranscriptMessageForDisplay({
            runId: runParams.runId,
            hidden: runParams.privateCompletion === true,
            inputProvenance: runParams.inputProvenance,
            message: write.message,
          }),
          prepareAssistantTranscriptMessage: runParams.prepareAssistantTranscriptMessage,
        });
        return message
          ? projectAgentHarnessTranscriptMessageForDisplay({
              runId: runParams.runId,
              hidden: runParams.privateCompletion === true,
              inputProvenance: runParams.inputProvenance,
              message,
            })
          : null;
      },
      message: {
        ...(params.nativeIdentity
          ? { __openclaw: { importedFrom: "claude-cli", ...params.nativeIdentity } }
          : {}),
        ...buildAssistantMessage({
          model: {
            api: "cli",
            provider: runParams.provider,
            id: params.modelId,
          },
          content: [{ type: "text", text: params.text }],
          stopReason: params.stopReason,
          usage: params.usage ?? buildUsageWithNoCost({}),
          timestamp: params.timestamp,
        }),
        // A paused turn owns visible progress, not a final answer. Keep the
        // existing keyed-segment contract without hiding narration or media.
        ...(params.yielded && params.stopReason === "stop"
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
      return { owned: result.code === "blocked" || result.code === "session-rebound" };
    }
    return {
      owned: true,
      idempotencyKey,
      ...(result.anchor ? { terminalAnchor: result.anchor } : {}),
    };
  } catch (error) {
    log.warn(`CLI assistant transcript persistence failed: ${formatErrorMessage(error)}`);
    return committed ? { owned: true, idempotencyKey } : { owned: false };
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
    // The read owner can reject after the callback has retained the write predicate.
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
          // Skip only this stale blocked-message write; the outer runner still returns blocked.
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
        await withSessionTranscriptWriteAssertion(
          write.readScope,
          write.assertCurrent,
          async () => {
            const manager = await withSessionTranscriptHydrationCaller("cli-context", () =>
              SessionManager.openAsync(write.readScope),
            );
            write.assertCurrent();
            await manager.appendMessageAsync(redactedUserMessage);
          },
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
