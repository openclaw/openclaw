import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { floorPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { parseCompactionDetails } from "../../../packages/agent-core/src/harness/compaction/compaction-details.js";
import { resolveAgentDir, resolveSessionAgentId } from "../../agents/agent-scope.js";
import { resolveContextTokensForModel } from "../../agents/context.js";
import {
  classifyCompactionReason,
  isBenignCompactionSkipResult,
} from "../../agents/embedded-agent-runner/compact-reasons.js";
import { resolveOwnerPromptNumbers } from "../../agents/owner-display.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { resolveSessionLimitSource } from "../../config/sessions/session-entry-provenance.js";
import { resolveSessionStorePathForScope } from "../../config/sessions/session-store-path.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { isAcpSessionKey, resolveSessionDispatchKind } from "../../sessions/session-key-utils.js";
import { matchCommandPrefix, rejectUnauthorizedCommand } from "./command-gates.js";
import { resolveBoundAcpThreadSessionKey } from "./commands-acp/targets.js";
import type { CommandHandler, CommandHandlerResult } from "./commands-types.js";
import { createCompactionNoticePayload } from "./compaction-notice.js";
import { stripMentions } from "./mentions.js";

function formatCompactionReason(reason?: string): string | undefined {
  const text = normalizeOptionalString(reason);
  if (!text) {
    return undefined;
  }
  const classification = classifyCompactionReason(reason);
  const label =
    classification === "no_compactable_entries"
      ? "nothing compactable in this session yet"
      : classification === "already_compacted"
        ? "session is already compacted"
        : classification === "below_threshold"
          ? normalizeLowercaseStringOrEmpty(reason).includes("already under target")
            ? "context is already under the compaction target"
            : "context is below the compaction threshold"
          : undefined;
  if (!label) {
    return text;
  }
  const separator = text.indexOf(":");
  const detail = separator === -1 ? undefined : normalizeOptionalString(text.slice(separator + 1));
  return detail ? `${label} (${detail})` : label;
}

function compactionUnavailable(reason: string, interruptionNotice = ""): CommandHandlerResult {
  return {
    shouldContinue: false,
    sessionCompaction: { compacted: false, reason },
    reply: {
      text: `⚙️ Compaction unavailable: ${reason}.${interruptionNotice}`,
      isStatusNotice: true,
    },
  };
}

function resolveManualCompactContextModelId(params: { provider: string; model: string }): string {
  const model = params.model;
  const slashIndex = model.indexOf("/");
  if (slashIndex <= 0) {
    return model;
  }

  const modelProvider = normalizeProviderId(model.slice(0, slashIndex));
  const selectedProvider = normalizeProviderId(params.provider);
  const modelId = model.slice(slashIndex + 1).trim();
  if (!modelId) {
    return model;
  }

  if (modelProvider === selectedProvider) {
    return modelId;
  }

  return model;
}

function isPendingCompaction(details: unknown): boolean {
  return (
    typeof details === "object" &&
    details !== null &&
    "pending" in details &&
    details.pending === true
  );
}

export async function handleCompactCommand(
  params: Parameters<CommandHandler>[0],
  _allowTextCommands: boolean,
  assertOwnerCurrent?: () => void,
): ReturnType<CommandHandler> {
  if (matchCommandPrefix(params.command.commandBodyNormalized, "/compact") === null) {
    return null;
  }
  const unauthorized = rejectUnauthorizedCommand(params, "/compact");
  if (unauthorized) {
    return unauthorized;
  }
  const operatorAuthority = params.opts?.operatorAuthority;
  const targetSessionEntry = params.commandInvocationSignal
    ? params.compactionSessionEntry
    : (params.sessionStore?.[params.sessionKey] ?? params.sessionEntry);
  if (!targetSessionEntry?.sessionId) {
    return compactionUnavailable("missing session id");
  }
  if (
    resolveSessionDispatchKind(params.sessionKey, targetSessionEntry) === "acp" ||
    isAcpSessionKey(await resolveBoundAcpThreadSessionKey(params))
  ) {
    return compactionUnavailable(
      "this conversation is bound to an ACP harness, which manages its own context; nothing was compacted",
    );
  }
  const runtime = await import("./commands-compact.runtime.js");
  const sessionId = targetSessionEntry.sessionId;
  const sessionAgentId = params.sessionKey
    ? resolveSessionAgentId({
        sessionKey: params.sessionKey,
        config: params.cfg,
        agentId: params.agentId,
      })
    : (params.agentId ?? "main");
  const currentAgentId = params.agentId ?? "main";
  const sessionAgentDir =
    sessionAgentId === currentAgentId && params.agentDir
      ? params.agentDir
      : resolveAgentDir(params.cfg, sessionAgentId);
  const raw = params.ctx.commandText ?? "";
  const stripped = params.isGroup
    ? stripMentions(raw, params.ctx, params.cfg, sessionAgentId)
    : raw;
  const trimmed = stripped.trim();
  const compactInstructions = trimmed.toLowerCase().startsWith("/compact")
    ? trimmed.slice("/compact".length).trimStart()
    : "";
  const customInstructions =
    (compactInstructions.startsWith(":")
      ? compactInstructions.slice(1).trimStart()
      : compactInstructions) || undefined;
  const liveContextTokens = floorPositiveFiniteNumber(params.contextTokens);
  const model = normalizeOptionalString(params.model);
  const provider = normalizeOptionalString(params.provider);
  const configuredContextTokens =
    model && provider
      ? resolveContextTokensForModel({
          cfg: params.cfg,
          provider,
          model: resolveManualCompactContextModelId({ provider, model }),
          allowAsyncLoad: false,
        })
      : undefined;
  const configuredBudget =
    configuredContextTokens !== undefined && configuredContextTokens > 0
      ? Math.floor(configuredContextTokens)
      : undefined;
  const contextTokenBudget =
    configuredBudget !== undefined
      ? liveContextTokens !== undefined
        ? Math.min(liveContextTokens, configuredBudget)
        : configuredBudget
      : (liveContextTokens ?? floorPositiveFiniteNumber(targetSessionEntry.contextTokens));
  const compactionStorePath = resolveSessionStorePathForScope({
    agentId: sessionAgentId,
    sessionKey: params.sessionKey,
    storePath:
      params.storePath ??
      resolveSessionStorePathCore(params.cfg.session?.store, { agentId: sessionAgentId }),
  });
  let expectedSession: InternalSessionEntry = targetSessionEntry;
  let compactionAccepted = false;
  let ingressAdopted = false;
  const assertOwnerBeforeAcceptance = () => {
    if (!compactionAccepted) {
      assertOwnerCurrent?.();
    }
  };
  let currentRead: Awaited<ReturnType<typeof runtime.prepareCurrentSessionEntry>>;
  using _ = { [Symbol.dispose]: () => currentRead?.release() };
  const prepareCurrentEntry = async () => {
    const prepared = await runtime.prepareCurrentSessionEntry({
      agentId: sessionAgentId,
      sessionKey: params.sessionKey,
      storePath: compactionStorePath,
      expected: expectedSession,
    });
    currentRead?.release();
    currentRead = prepared;
    return prepared;
  };
  let interruptionNotice = "";
  const authorityFailure = () => {
    const reason =
      params.commandInvocationSignal?.aborted || params.opts?.abortSignal?.aborted
        ? "command invocation closed"
        : undefined;
    return reason ? compactionUnavailable(reason, interruptionNotice) : undefined;
  };
  let failure = authorityFailure();
  if (failure) {
    return failure;
  }
  assertOwnerBeforeAcceptance();
  const target = runtime.captureSessionTarget({
    storeScope: compactionStorePath,
    sessionKey: params.sessionKey,
    aliases: [sessionId],
    incarnation: sessionId,
    agentId: sessionAgentId,
  });
  const signals = [params.opts?.abortSignal, params.commandInvocationSignal].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
  let activeOperations: readonly import("../../sessions/session-controller.js").ReplyOperation[] =
    [];
  let capturedAbortableCount = 0;
  let capturedReplays: import("../../sessions/reply-operation-compaction-replay.js").ReplyOperationCompactionReplay[] =
    [];
  let canReplayAfterCompaction = false;
  try {
    const commandResult = await runtime.runSessionMutation({
      target,
      kind: "compaction",
      policy: "preempt",
      signal,
      preempt: {
        activeRun: "abort-if-abortable",
        waitingInputs: "keep",
        cause: "compact",
        shouldPreempt: () => {
          failure ??= authorityFailure();
          if (failure) {
            return false;
          }
          assertOwnerBeforeAcceptance();
          currentRead?.assertCurrent();
          const abortableOperations = activeOperations.filter(
            (operation) => !operation.result && runtime.isReplyOperationAbortable(operation),
          );
          if (abortableOperations.length > 0) {
            capturedAbortableCount = abortableOperations.length;
            capturedReplays = abortableOperations
              .map((operation) => runtime.consumeReplyOperationCompactionReplay(operation))
              .filter(
                (
                  entry,
                ): entry is import("../../sessions/reply-operation-compaction-replay.js").ReplyOperationCompactionReplay =>
                  entry !== undefined,
              );
            interruptionNotice =
              "\n⚠️ Your in-flight request was aborted by compaction — please resend it.";
          }
          return true;
        },
      },
      prepare: async ({ operations }) => {
        activeOperations = operations;
        const abortable = operations.filter(
          (operation) => !operation.result && runtime.isReplyOperationAbortable(operation),
        );
        if (abortable.length > 0) {
          const settled = await runtime.waitForSessionControllerSettlement(
            Promise.all(abortable.map((operation) => operation.ownerSettlement)).then(
              () => undefined,
            ),
            60_000,
          );
          failure = authorityFailure();
          if (failure) {
            return;
          }
          assertOwnerBeforeAcceptance();
          if (!settled) {
            if (!(await prepareCurrentEntry())) {
              failure = compactionUnavailable("command session changed", interruptionNotice);
              return;
            }
            params.opts?.turnAdoptionLifecycle?.abortSignal?.throwIfAborted();
            await params.opts?.turnAdoptionLifecycle?.onAdopted();
            ingressAdopted = true;
            failure = authorityFailure();
            if (!failure) {
              assertOwnerBeforeAcceptance();
              currentRead?.assertCurrent();
            }
          }
        }
      },
      run: async () => {
        if (failure) {
          return failure;
        }
        const thinkLevel =
          params.resolvedThinkLevel ?? (await params.resolveDefaultThinkingLevel());
        failure = authorityFailure();
        if (failure) {
          return failure;
        }
        assertOwnerBeforeAcceptance();
        const prepared = await prepareCurrentEntry();
        if (!prepared) {
          return compactionUnavailable("command session changed", interruptionNotice);
        }
        expectedSession = prepared.entry;
        if (params.sessionStore) {
          params.sessionStore[params.sessionKey] = prepared.entry;
        }
        const runTarget = runtime.resolveManualCompactionRunTarget({
          provider: params.provider,
          entry: prepared.entry,
          cfg: params.cfg,
          agentId: sessionAgentId,
          sessionKey: params.sessionKey,
        });
        const assertActive = () => {
          assertOwnerBeforeAcceptance();
          params.opts?.abortSignal?.throwIfAborted();
          params.commandInvocationSignal?.throwIfAborted();
          currentRead?.assertCurrent();
        };
        if (!ingressAdopted) {
          params.opts?.turnAdoptionLifecycle?.abortSignal?.throwIfAborted();
          await params.opts?.turnAdoptionLifecycle?.onAdopted();
        }
        failure = authorityFailure();
        if (failure) {
          return failure;
        }
        assertActive();
        const replyOperation = params.opts?.replyOperation;
        replyOperation?.setPhase("preflight_compacting");
        const compaction = runtime.compactEmbeddedAgentSession(
          {
            abortSignal: params.opts?.abortSignal,
            contextEngineAgentId: sessionAgentId,
            sessionId,
            sessionKey: params.sessionKey,
            sessionTarget: {
              agentId: sessionAgentId,
              sessionId,
              sessionKey: params.sessionKey,
              storePath: compactionStorePath,
            },
            allowGatewaySubagentBinding: true,
            messageChannel: params.command.channel,
            clientCaps: params.ctx.GatewayClientCaps,
            conversationToolPolicy: params.ctx.ConversationToolPolicy,
            conversationId: params.ctx.ChatId,
            messageThreadId: params.ctx.MessageThreadId,
            operatorProfileId: operatorAuthority?.profileId,
            groupId: expectedSession.groupId,
            groupChannel: expectedSession.groupChannel,
            groupSpace: expectedSession.space,
            spawnedBy: resolveSessionLimitSource(expectedSession).sessionKey,
            senderId: params.command.senderId,
            senderName: params.ctx.SenderName,
            senderUsername: params.ctx.SenderUsername,
            senderE164: params.ctx.SenderE164,
            inputProvenance: params.ctx.InputProvenance,
            sessionFile: params.sessionKey,
            workspaceDir: params.workspaceDir,
            agentDir: sessionAgentDir,
            config: params.cfg,
            agentAccountId: params.ctx.AccountId,
            conversationRoutePeerId: params.ctx.ConversationRoutePeerId,
            chatType: normalizeChatType(params.ctx.ChatType),
            skillsSnapshot: expectedSession.skillsSnapshot,
            toolOverrides: expectedSession.toolOverrides,
            provider: params.provider,
            model: params.model,
            authProfileId: expectedSession.authProfileOverride,
            authProfileIdSource: resolveCollapsedSessionAuthPinSource(expectedSession),
            contextTokenBudget,
            currentTokenCount: runtime.resolveFreshSessionTotalTokens(prepared.entry),
            ...runTarget,
            sessionEntry: expectedSession,
            modelSelectionLocked: expectedSession.modelSelectionLocked === true,
            thinkLevel,
            bashElevated: {
              enabled: false,
              allowed: false,
              defaultLevel: "off",
            },
            customInstructions,
            trigger: "manual",
            ownerNumbers: resolveOwnerPromptNumbers({
              ownerNumbers: params.command.ownerList,
              senderId: params.command.senderId,
              senderIsOwner: params.command.senderIsOwner,
            }),
          },
          {
            assertActive,
            sourceAuthority: { assertActive, operatorAuthority },
            onCommitted: (accepted) => {
              compactionAccepted = true;
              currentRead?.release();
              currentRead = undefined;
              expectedSession = accepted.entry;
              if (params.sessionStore) {
                params.sessionStore[params.sessionKey] = accepted.entry;
              }
            },
            onHostCompactionCommitted: () => {
              compactionAccepted = true;
              currentRead?.release();
              currentRead = undefined;
            },
          },
        );
        const result = await compaction.finally(() => replyOperation?.setPhase("running"));
        currentRead?.release();
        currentRead = undefined;

        const tokensAfterCompaction = result.result?.tokensAfter;
        const didCompact = result.ok && result.compacted;
        const pending =
          result.ok && !result.compacted && isPendingCompaction(result.result?.details);
        let compactLabel = pending
          ? "Compaction sent"
          : result.ok || isBenignCompactionSkipResult(result)
            ? "Compaction skipped"
            : "Compaction failed";
        if (didCompact) {
          compactLabel =
            tokensAfterCompaction === undefined
              ? "Compaction finished (resulting context unknown)"
              : result.result?.tokensBefore != null
                ? `Compacted (${runtime.formatTokenCount(result.result.tokensBefore)} → ${runtime.formatTokenCount(tokensAfterCompaction)})`
                : "Compacted";
          const compactionCount = await runtime.incrementCompactionCount({
            agentId: sessionAgentId,
            sessionEntry: expectedSession,
            sessionStore: params.sessionStore,
            sessionKey: params.sessionKey,
            storePath: compactionStorePath,
            tokensAfter: result.result?.tokensAfter,
            compactionKind: result.compactionKind,
            expectedSession,
            transcriptByteCompactionLatch:
              result.compactionKind === "native-harness" ? undefined : null,
          });
          if (compactionCount === undefined) {
            return compactionUnavailable("session accounting failed", interruptionNotice);
          }
        }
        failure = authorityFailure();
        if (failure) {
          return failure;
        }
        const totalTokens = didCompact
          ? tokensAfterCompaction
          : (pending && result.result?.tokensBefore) ||
            runtime.resolveFreshSessionTotalTokens(targetSessionEntry);
        const contextSummary = runtime.formatContextUsageShort(
          totalTokens !== undefined && totalTokens > 0 ? totalTokens : null,
          contextTokenBudget ?? null,
        );
        const reason =
          formatCompactionReason(result.reason) ?? (didCompact ? undefined : "no reason reported");
        const line = `${compactLabel}${reason ? `: ${reason}` : ""} • ${contextSummary}`;
        const details = parseCompactionDetails(result.result?.details);
        const degradedNotice =
          didCompact && details?.qualityDegraded
            ? `\n${createCompactionNoticePayload({ phase: "degraded", summaryRefused: details.summaryRefused }).text}`
            : "";
        runtime.enqueueSystemEvent(line, {
          sessionKey: resolveSystemEventQueueKey(params.sessionKey, sessionAgentId),
        });
        canReplayAfterCompaction = didCompact || result.ok || isBenignCompactionSkipResult(result);
        return {
          shouldContinue: false,
          sessionCompaction: {
            compacted: didCompact,
            reason: result.reason,
            tokensBefore: result.result?.tokensBefore,
            tokensAfter: tokensAfterCompaction,
          },
          reply: {
            text: `⚙️ ${line}${degradedNotice}${interruptionNotice}`,
            isStatusNotice: true,
          },
        };
      },
    });
    if (
      canReplayAfterCompaction &&
      capturedAbortableCount > 0 &&
      capturedReplays.length === capturedAbortableCount &&
      !authorityFailure()
    ) {
      const nextSessionId =
        compactionAccepted && expectedSession.sessionId !== targetSessionEntry.sessionId
          ? expectedSession.sessionId
          : undefined;
      let replayedCount = 0;
      for (const entry of capturedReplays) {
        if (entry.replay(nextSessionId ? { nextSessionId } : undefined)) {
          replayedCount += 1;
        }
      }
      if (replayedCount === capturedAbortableCount && commandResult?.reply?.text) {
        const replayNotice =
          "\n↻ Your in-flight request was interrupted by compaction and will run again now.";
        return {
          ...commandResult,
          reply: {
            ...commandResult.reply,
            text: commandResult.reply.text.replace(interruptionNotice, replayNotice),
          },
        };
      }
    }
    return commandResult;
  } catch (error) {
    const refusal = authorityFailure();
    if (refusal) {
      return refusal;
    }
    if (error instanceof runtime.SessionMutationPreemptTimeoutError) {
      return compactionUnavailable("the previous run is still stopping", interruptionNotice);
    }
    throw error;
  }
}
