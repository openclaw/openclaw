import { recordChannelActivity } from "openclaw/plugin-sdk/channel-activity-runtime";
import type { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { upsertChannelPairingRequest } from "openclaw/plugin-sdk/conversation-runtime";
import { resolvePromptHistoryLimit } from "openclaw/plugin-sdk/number-runtime";
import { resolveTextChunkLimit } from "openclaw/plugin-sdk/reply-chunking";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { danger, sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { runDetachedWebhookWork } from "openclaw/plugin-sdk/webhook-request-guards";
import type { RegisterTelegramHandlerParams } from "./bot-handlers.types.js";
import { createTelegramDirectAvatarResolver } from "./bot-message-avatar.js";
import {
  buildTelegramMessageContext,
  type BuildTelegramMessageContextParams,
} from "./bot-message-context.js";
import { telegramSessionStoreRuntime as sessionStore } from "./bot-message-context.session.runtime.js";
import { dispatchTelegramMessage } from "./bot-message-dispatch.js";
import {
  createTelegramSpooledReplayParticipant,
  createTelegramSpooledReplayDeferredParticipant,
  getTelegramSpooledReplayDeferredParticipant,
  getTelegramSpooledReplayLifecycle,
  isTelegramSpooledReplayUpdate,
  type TelegramMessageProcessingResult,
} from "./bot-processing-outcome.js";
import type { TelegramBotOptions } from "./bot.types.js";
import { buildTelegramThreadParams, resolveTelegramStreamMode } from "./bot/helpers.js";
import { resolveTelegramDmHistoryLimit } from "./dm-history.js";
import type { TelegramTransport } from "./fetch.js";
import { isTelegramForumTopicTitleUpdate } from "./forum-service-message.js";
import { TELEGRAM_TEXT_CHUNK_LIMIT } from "./outbound-adapter.js";
import { resolveTelegramPromptContextSource } from "./prompt-context-projection.js";
import { TELEGRAM_RICH_TEXT_LIMIT } from "./rich-message.js";
import { resolveTelegramRichMessages } from "./rich-messages-config.js";
import { resolveSpooledUpdatePersistenceRetryDelayMs } from "./telegram-ingress-spool.js";
import { planTelegramOutboundTextPages } from "./telegram-text-delivery.js";

function abortedProcessingResult(
  signal: AbortSignal,
  fallback: string,
): TelegramMessageProcessingResult {
  return signal.reason === "skipped"
    ? { kind: "skipped" }
    : { kind: "failed-retryable", error: signal.reason ?? new Error(fallback) };
}

type TelegramMessageProcessorDeps = Omit<
  BuildTelegramMessageContextParams,
  | "sessionRuntime"
  | "primaryCtx"
  | "allMedia"
  | "storeAllowFrom"
  | "options"
  | "cfg"
  | "historyLimit"
  | "dmHistoryLimit"
  | "dmPolicy"
  | "allowFrom"
  | "groupAllowFrom"
  | "ackReactionScope"
> & {
  runtime: RuntimeEnv;
  buildContext: typeof buildChannelInboundEventContext;
  telegramTransport?: TelegramTransport;
  opts: Pick<
    TelegramBotOptions,
    | "token"
    | "fetchAbortSignal"
    | "ownerAgentId"
    | "allowFrom"
    | "groupAllowFrom"
    | "replyToMode"
    | "dispatchReplyFromConfig"
  >;
};

export function resolveTelegramMessageTurnSettings(params: {
  accountId: string;
  senderId?: string | number;
  cfg: OpenClawConfig;
  telegramCfg: TelegramAccountConfig;
  opts: Pick<TelegramBotOptions, "allowFrom" | "groupAllowFrom" | "replyToMode">;
}) {
  const allowFrom = params.opts.allowFrom ?? params.telegramCfg.allowFrom;
  const telegramTextLimit = resolveTelegramRichMessages({
    cfg: params.cfg,
    accountId: params.accountId,
    accountConfig: params.telegramCfg,
  })
    ? TELEGRAM_RICH_TEXT_LIMIT
    : TELEGRAM_TEXT_CHUNK_LIMIT;
  return {
    ackReactionScope: params.cfg.messages?.ackReactionScope ?? "group-mentions",
    allowFrom,
    dmPolicy: params.telegramCfg.dmPolicy ?? "pairing",
    dmHistoryLimit: resolveTelegramDmHistoryLimit({
      config: params.telegramCfg,
      senderId: params.senderId,
    }),
    groupAllowFrom:
      params.opts.groupAllowFrom ??
      params.telegramCfg.groupAllowFrom ??
      params.telegramCfg.allowFrom ??
      allowFrom,
    historyLimit: resolvePromptHistoryLimit(
      params.telegramCfg.historyLimit ?? params.cfg.messages?.groupChat?.historyLimit,
    ),
    replyToMode: params.opts.replyToMode ?? params.telegramCfg.replyToMode ?? "off",
    streamMode: resolveTelegramStreamMode(params.telegramCfg),
    textLimit: Math.min(
      resolveTextChunkLimit(params.cfg, "telegram", params.accountId, {
        fallbackLimit: telegramTextLimit,
      }),
      telegramTextLimit,
    ),
  };
}
export const createTelegramMessageProcessor = (
  deps: TelegramMessageProcessorDeps,
): RegisterTelegramHandlerParams["processMessage"] => {
  const { runtime, buildContext, opts, ...contextOptions } = deps;
  const { bot, account } = contextOptions;
  const sessionRuntime = { ...sessionStore, buildChannelInboundEventContext: buildContext };
  const resolveDirectAvatar = createTelegramDirectAvatarResolver({
    api: bot.api,
    abortSignal: opts.fetchAbortSignal,
    accountId: account.accountId,
    token: opts.token,
    transport: deps.telegramTransport,
  });
  const contextRuntime = { recordChannelActivity };

  return async ({
    ctx: primaryCtx,
    allMedia,
    storeAllowFrom,
    turnContext,
    options,
    replyMedia,
    replyChain,
    promptContext,
    resolveSenderMedia,
  }) => {
    const turnCfg = turnContext.cfg;
    const turnTelegramCfg = turnContext.telegramCfg;
    const turnSettings = resolveTelegramMessageTurnSettings({
      accountId: account.accountId,
      senderId: primaryCtx.message.from?.id,
      cfg: turnCfg,
      telegramCfg: turnTelegramCfg,
      opts,
    });
    const context = await buildTelegramMessageContext({
      ...contextOptions,
      resolveDirectAvatar,
      nativeCommandNames: deps.nativeCommandNames,
      primaryCtx,
      allMedia,
      replyMedia,
      replyChain,
      promptContext,
      resolveSenderMedia,
      storeAllowFrom,
      options,
      cfg: turnCfg,
      ownerAgentId: opts.ownerAgentId,
      ...turnSettings,
      runtime: contextRuntime,
      sessionRuntime,
      upsertPairingRequest: upsertChannelPairingRequest,
    });
    if (!context) {
      return { kind: "skipped" };
    }
    if (
      isTelegramForumTopicTitleUpdate(context.primaryCtx.message) &&
      !context.isGroup &&
      context.threadSpec.scope === "dm"
    ) {
      if (context.threadSpec.id == null) {
        // A malformed or incomplete title event has no safe session target.
        return { kind: "completed" };
      }
      let metadataTask: Promise<unknown> | undefined;
      let metadataError: unknown;
      await context.turn.recordInboundSession({
        storePath: context.turn.storePath,
        sessionKey: context.ctxPayload.SessionKey,
        ctx: context.ctxPayload,
        createIfMissing: false,
        onRecordError: (err) => {
          metadataError = err;
        },
        trackSessionMetaTask: (task) => {
          metadataTask = task;
        },
      });
      await metadataTask;
      if (metadataError !== undefined) {
        throw metadataError instanceof Error
          ? metadataError
          : new Error("Telegram topic metadata update failed", { cause: metadataError });
      }
      // Topic create/edit service messages update an existing title; they are
      // metadata events, not user turns that should invoke an agent response.
      return { kind: "completed" };
    }
    const spooledReplay =
      options?.spooledReplay === true || isTelegramSpooledReplayUpdate(primaryCtx.update);
    if (!spooledReplay) {
      await turnContext.onDispatchStart?.();
    }
    const runTelegramDispatch = async (
      turnAdoptionLifecycle?: GetReplyOptions["turnAdoptionLifecycle"],
    ): Promise<TelegramMessageProcessingResult> => {
      try {
        const dispatchResult = await dispatchTelegramMessage({
          context,
          bot,
          cfg: context.cfg,
          runtime,
          replyToMode: turnSettings.replyToMode,
          streamMode: turnSettings.streamMode,
          textLimit: turnSettings.textLimit,
          telegramCfg: turnTelegramCfg,
          opts,
          retryDispatchErrors: spooledReplay,
          suppressFailureFallback: spooledReplay,
          turnAdoptionLifecycle,
        });
        if (dispatchResult?.kind === "failed-retryable") {
          return {
            kind: "failed-retryable",
            error: dispatchResult.error,
          };
        }
        return { kind: "completed" };
      } catch (err) {
        runtime.error?.(danger(`telegram message processing failed: ${String(err)}`));
        if (!spooledReplay) {
          try {
            await bot.api.sendMessage(
              context.chatId,
              "Something went wrong while processing your request. Please try again.",
              buildTelegramThreadParams(context.threadSpec),
            );
          } catch {}
        }
        return {
          kind: "failed-retryable",
          error: err,
        };
      }
    };

    // Spooled ingress: complete the spool row at turn adoption (recovery state
    // persisted), not settle. The deferred participant hands ownership back to
    // the spool drain so the per-chat lane frees while the agent turn continues.
    if (spooledReplay) {
      const existingParticipant =
        turnContext.spooledReplayParticipant ??
        (options?.isolateSpooledReplaySettlement
          ? undefined
          : getTelegramSpooledReplayDeferredParticipant());
      const participant =
        existingParticipant ??
        (options?.isolateSpooledReplaySettlement
          ? undefined
          : createTelegramSpooledReplayDeferredParticipant(
              `agent-turn:${context.chatId}:${context.ctxPayload.MessageSid ?? Date.now()}`,
            )) ??
        createTelegramSpooledReplayParticipant(
          `agent-turn:${context.chatId}:${context.ctxPayload.MessageSid ?? Date.now()}`,
        );
      let adopted = false;
      let adoptionAttempted = false;
      let adoptionFinalizationError: unknown;
      let deferred = false;
      let settledResult: TelegramMessageProcessingResult | undefined;
      let settlement: Promise<TelegramMessageProcessingResult> | undefined;
      const settle = async (
        result: TelegramMessageProcessingResult,
        phase: "adopted" | "terminal",
      ): Promise<TelegramMessageProcessingResult> => {
        if (settledResult) {
          return settledResult;
        }
        if (settlement) {
          return await settlement;
        }
        settlement = (async () => {
          let finalized: TelegramMessageProcessingResult;
          try {
            finalized = turnContext.finalizeSpooledReplayResult
              ? await turnContext.finalizeSpooledReplayResult(result, phase)
              : result;
          } catch (error) {
            finalized = { kind: "failed-retryable", error };
          }
          // A deferred queue item still owns the turn when its admission
          // callback fails. Leave the spool participant pending so the queue
          // can retry admission without creating a second ingress owner.
          if (phase === "adopted" && finalized.kind !== "completed") {
            return finalized;
          }
          if (phase === "adopted" && finalized.kind === "completed") {
            adopted = true;
          }
          settledResult = finalized;
          participant.settle(finalized);
          return finalized;
        })();
        try {
          return await settlement;
        } finally {
          if (!settledResult) {
            settlement = undefined;
          }
        }
      };
      const run = async () => {
        const drainLifecycle = getTelegramSpooledReplayLifecycle();
        // Participant always owns an AbortSignal on the spooled-replay path;
        // merge optional drain/context signals without widening to undefined.
        const turnAbortSignals = [
          participant.abortSignal,
          turnContext.spooledReplayAbortSignal,
          drainLifecycle?.abortSignal,
        ].filter((signal): signal is AbortSignal => signal !== undefined);
        const turnAbortSignal =
          turnAbortSignals.length === 1
            ? participant.abortSignal
            : AbortSignal.any(turnAbortSignals);
        const singleInput =
          options?.directUserMessage && !options.spooledReplay && primaryCtx.update
            ? getTelegramSpooledReplayLifecycle(primaryCtx.update)?.abortSignal
            : undefined;
        const freeze = singleInput
          ? (await import("./prepared-command-text.js")).freezeTelegramCommandPages
          : undefined;
        const result = await runTelegramDispatch({
          admission: "exclusive",
          abortSignal: turnAbortSignal,
          // Buffered turns may represent several update_ids. Only the original,
          // unbuffered message can attach this drain's single-event identity.
          singleReplyIngress:
            singleInput && freeze
              ? {
                  signal: singleInput,
                  preparePages: (payload, formatting) => ({
                    remaining: freeze(
                      planTelegramOutboundTextPages(payload.text ?? "", {
                        cfg: turnCfg,
                        accountId: account.accountId,
                        accountConfig: turnTelegramCfg,
                        formatting,
                      }),
                    ),
                    transcriptMessageId:
                      resolveTelegramPromptContextSource(payload)?.transcriptMessageId,
                  }),
                }
              : undefined,
          onAdopted: async () => {
            if (adopted) {
              return;
            }
            adoptionAttempted = true;
            const adoptedResult = await settle({ kind: "completed" }, "adopted");
            if (adoptedResult.kind !== "completed") {
              adoptionFinalizationError =
                adoptedResult.kind === "failed-retryable"
                  ? adoptedResult.error
                  : new Error("telegram spooled turn adoption was not completed");
              throw adoptionFinalizationError;
            }
            await drainLifecycle?.onAdopted();
          },
          onDeferred: () => {
            deferred = true;
            drainLifecycle?.onDeferred();
            turnContext.onTurnDeferred?.();
          },
          onDeferredHeartbeat: () => participant.heartbeat(),
          deferredHeartbeatIntervalMs: participant.heartbeatIntervalMs,
          onAbandoned: () => {
            if (!adopted) {
              void settle({ kind: "failed-retryable", error: "turn-abandoned" }, "terminal");
            }
            // Generic reply abandonment is synchronous; Telegram has no
            // owner-local resource teardown gated on core claim release.
            void drainLifecycle?.onAbandoned();
          },
          onDropped: async (reason) => {
            if (adopted) {
              return;
            }
            const dropped = await settle({ kind: "dropped", reason }, "terminal");
            if (dropped.kind !== "dropped") {
              throw dropped.kind === "failed-retryable"
                ? dropped.error
                : new Error("telegram spooled queue drop was not completed");
            }
            await drainLifecycle?.onDropped?.(reason);
          },
        });
        if (adopted) {
          return { kind: "completed" } satisfies TelegramMessageProcessingResult;
        }
        if (settledResult) {
          return settledResult;
        }
        if (turnAbortSignal.aborted) {
          return await settle(
            abortedProcessingResult(
              turnAbortSignal,
              "telegram spooled replay owner cancelled before adoption",
            ),
            "terminal",
          );
        }
        if (adoptionAttempted && !deferred && result.kind === "completed") {
          runtime.error?.(
            danger(
              `telegram spooled turn adoption finalization failed after active steer commit: ${String(
                adoptionFinalizationError,
              )}`,
            ),
          );
          let retryError = adoptionFinalizationError;
          let retryAttempt = 0;
          while (!turnAbortSignal.aborted) {
            retryAttempt += 1;
            try {
              const completed =
                (await turnContext.completeSpooledReplayAfterIrrevocableAdoption?.(retryError)) ??
                ({ kind: "completed" } satisfies TelegramMessageProcessingResult);
              if (completed.kind === "completed") {
                adopted = true;
                settledResult = completed;
                participant.settle(completed);
                return completed;
              }
              retryError =
                completed.kind === "failed-retryable"
                  ? completed.error
                  : new Error("telegram spooled turn adoption was not completed");
            } catch (error) {
              retryError = error;
            }
            const delayMs = resolveSpooledUpdatePersistenceRetryDelayMs(retryAttempt);
            runtime.error?.(
              danger(
                `telegram spooled turn durable replay protection retry ${retryAttempt} failed after active steer commit; retrying in ${delayMs}ms: ${String(retryError)}`,
              ),
            );
            try {
              await sleepWithAbort(delayMs, turnAbortSignal);
            } catch {
              break;
            }
          }
          if (turnAbortSignal.aborted && !participant.abortSignal.aborted) {
            participant.settle(
              abortedProcessingResult(turnAbortSignal, "telegram spooled replay owner cancelled"),
            );
          }
          return await participant.task;
        }
        if (deferred) {
          return await participant.task;
        }
        return await settle(result, "terminal");
      };
      // Ingress returns at adoption; dispatch still owns draft cleanup and fallback delivery.
      void runDetachedWebhookWork(run).catch((error: unknown) =>
        settle({ kind: "failed-retryable", error }, "terminal"),
      );
      return await participant.task;
    }

    return await runTelegramDispatch();
  };
};
