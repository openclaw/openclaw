import { recordChannelActivity } from "openclaw/plugin-sdk/channel-activity-runtime";
import type { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { upsertChannelPairingRequest } from "openclaw/plugin-sdk/conversation-runtime";
import { resolvePromptHistoryLimit } from "openclaw/plugin-sdk/number-runtime";
import { resolveTextChunkLimit } from "openclaw/plugin-sdk/reply-chunking";
import { bindReplyInputLane } from "openclaw/plugin-sdk/reply-reference";
import { danger, sleepWithAbort } from "openclaw/plugin-sdk/runtime-env";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { runDetachedWebhookWork } from "openclaw/plugin-sdk/webhook-request-guards";
import type {
  RegisterTelegramHandlerParams,
  TelegramTurnAdoptionLifecycle,
} from "./bot-handlers.types.js";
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
import { TelegramMessageDispatchReplayForgetError } from "./message-dispatch-dedupe.js";
import { TELEGRAM_TEXT_CHUNK_LIMIT } from "./outbound-adapter.js";
import { TELEGRAM_RICH_TEXT_LIMIT } from "./rich-message.js";
import { resolveTelegramRichMessages } from "./rich-messages-config.js";
import { resolveSpooledUpdatePersistenceRetryDelayMs } from "./telegram-ingress-spool.js";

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
  | "abortSignal"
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
    resolveBufferedReplyMedia,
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
    const preflightAbortSignals = [
      turnContext.spooledReplayParticipant?.abortSignal,
      turnContext.spooledReplayAbortSignal,
      getTelegramSpooledReplayLifecycle()?.abortSignal,
    ].filter((signal): signal is AbortSignal => signal !== undefined);
    const preflightAbortSignal =
      preflightAbortSignals.length > 1
        ? AbortSignal.any(preflightAbortSignals)
        : preflightAbortSignals[0];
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
      resolveBufferedReplyMedia,
      storeAllowFrom,
      options,
      cfg: turnCfg,
      ownerAgentId: opts.ownerAgentId,
      ...turnSettings,
      runtime: contextRuntime,
      sessionRuntime,
      upsertPairingRequest: upsertChannelPairingRequest,
      abortSignal: preflightAbortSignal,
    });
    if (!context) {
      if (preflightAbortSignal?.aborted) {
        return abortedProcessingResult(
          preflightAbortSignal,
          "telegram message preparation cancelled before dispatch",
        );
      }
      return { kind: "skipped" };
    }
    if (
      isTelegramForumTopicTitleUpdate(context.primaryCtx.message) &&
      !context.isGroup &&
      context.threadSpec.scope === "dm"
    ) {
      if (context.threadSpec.id == null) {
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
      return { kind: "completed" };
    }
    const spooledReplay =
      options?.spooledReplay === true || isTelegramSpooledReplayUpdate(primaryCtx.update);
    if (!spooledReplay) {
      await turnContext.onDispatchStart?.();
    }
    const runTelegramDispatch = async (
      turnAdoptionLifecycle?: TelegramTurnAdoptionLifecycle,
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
        const turnAbortSignals = [
          participant.abortSignal,
          turnContext.spooledReplayAbortSignal,
          drainLifecycle?.abortSignal,
        ].filter((signal): signal is AbortSignal => signal !== undefined);
        const turnAbortSignal =
          turnAbortSignals.length === 1
            ? participant.abortSignal
            : AbortSignal.any(turnAbortSignals);
        const result = await runTelegramDispatch({
          admission: "exclusive",
          readQueuedEdit: context.ctxPayload.CommandSource ? undefined : turnContext.readQueuedEdit,
          abortSignal: turnAbortSignal,
          ...bindReplyInputLane(
            turnContext.onTurnDeferred,
            (error) => adopted || error instanceof TelegramMessageDispatchReplayForgetError,
          ),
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
            if (!turnContext.callbackReplayClaimed) {
              await drainLifecycle?.onAdopted();
            }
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
      void runDetachedWebhookWork(run).catch((error: unknown) =>
        settle({ kind: "failed-retryable", error }, "terminal"),
      );
      return await participant.task;
    }

    return await runTelegramDispatch();
  };
};
