// Resolves outbound channel adapters and executes their send lifecycle.
import type {
  ChannelMessageAdapterShape,
  ChannelMessageSendAttemptContext,
  ChannelMessageSendAttemptKind,
  ChannelMessageSendResult,
} from "../../channels/message/types.js";
import { unknownSendReconciliationKinds } from "../../channels/message/types.js";
import { createChannelRegistryLoader } from "../../channels/plugins/registry-loader.js";
import type {
  ChannelOutboundAdapter,
  ChannelOutboundPayloadContext,
  ChannelOutboundTargetRef,
} from "../../channels/plugins/types.adapters.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeRegistryScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import {
  claimActiveContinuationEffect,
  completeActiveContinuationEffect,
  recordActiveContinuationTimeoutBarrier,
} from "../../state/continuation-turn-context.js";
import { formatErrorMessage } from "../errors.js";
import type {
  ChannelHandler,
  ChannelHandlerParams,
  DurableFinalDeliveryRequirement,
  DurableFinalDeliveryRequirements,
  OutboundDurableDeliverySupport,
  PlatformSendRoute,
} from "./deliver-contracts.js";
import { assertOutboundHandoffCurrent } from "./deliver-handoff.js";
import { PlatformMessageNotDispatchedError, type OutboundDeliveryResult } from "./deliver-types.js";
import {
  attachOutboundDeliveryCommitHook,
  type OutboundDeliveryCommitHook,
} from "./delivery-commit-hooks.js";
import type { OutboundMessageSendOverrides } from "./message-plan.js";

const log = createSubsystemLogger("outbound/deliver");

const loadChannelBootstrapRuntime = createLazyRuntimeModule(
  () => import("./channel-bootstrap.runtime.js"),
);
const loadChannelPluginFromRegistry = createChannelRegistryLoader((entry) => entry.plugin);

export async function createChannelHandler(params: ChannelHandlerParams): Promise<ChannelHandler> {
  const { plugin, pluginRegistry } = await loadBootstrappedChannelPlugin(params);
  const handler = withPluginRuntimeRegistryScope(pluginRegistry, () =>
    createPluginHandler({ ...params, outbound: plugin?.outbound, message: plugin?.message }),
  );
  if (!handler) {
    const message = `Outbound not configured for channel: ${params.channel}`;
    throw new PlatformMessageNotDispatchedError(message, { cause: new Error(message) });
  }
  return scopeChannelHandler(handler, pluginRegistry);
}

async function loadBootstrappedChannelPlugin(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  channel: string;
}): Promise<{ plugin?: ChannelPlugin; pluginRegistry?: PluginRegistry }> {
  const scopedRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  const plugin = await loadChannelPluginFromRegistry(params.channel);
  if (plugin?.outbound || plugin?.message?.send?.text) {
    // Both adapter surfaces belong to this registration, including an omitted
    // surface. A second lookup could attach another plugin's send lifecycle.
    return { plugin, pluginRegistry: scopedRegistry };
  }
  const { bootstrapOutboundChannelPluginAsync } = await loadChannelBootstrapRuntime();
  const pluginRegistry = await bootstrapOutboundChannelPluginAsync({
    channel: params.channel,
    cfg: params.cfg,
    agentId: params.agentId,
  });
  return {
    plugin: pluginRegistry?.channels.find((entry) => entry.plugin.id === params.channel)?.plugin,
    pluginRegistry,
  };
}

function scopeChannelHandler(
  handler: ChannelHandler,
  registry: PluginRegistry | undefined,
): ChannelHandler {
  if (!registry) {
    return handler;
  }
  return Object.fromEntries(
    Object.entries(handler).map(([key, value]) => {
      if (typeof value !== "function") {
        return [key, value];
      }
      const call = value as (...args: unknown[]) => unknown;
      return [
        key,
        (...args: unknown[]) => withPluginRuntimeRegistryScope(registry, () => call(...args)),
      ];
    }),
  ) as ChannelHandler;
}

export async function resolveOutboundDurableFinalDeliverySupport(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  channel: string;
  requirements?: DurableFinalDeliveryRequirements;
}): Promise<OutboundDurableDeliverySupport> {
  const { plugin } = await loadBootstrappedChannelPlugin(params);
  const outbound = plugin?.outbound;
  const message = plugin?.message;
  if (!message?.send?.text && !outbound?.sendText) {
    return { ok: false, reason: "missing_outbound_handler" };
  }

  const messageDurableFinal = message?.durableFinal;
  const durableFinal =
    messageDurableFinal?.capabilities ?? outbound?.deliveryCapabilities?.durableFinal;
  for (const [capability, required] of Object.entries(params.requirements ?? {}) as Array<
    [DurableFinalDeliveryRequirement, boolean | undefined]
  >) {
    if (
      required === true &&
      (durableFinal?.[capability] !== true ||
        (capability === "reconcileUnknownSend" &&
          typeof messageDurableFinal?.reconcileUnknownSend !== "function"))
    ) {
      return { ok: false, reason: "capability_mismatch", capability };
    }
  }

  if (params.requirements?.reconcileUnknownSend === true) {
    const supportedKinds = messageDurableFinal?.reconcileUnknownSendKinds;
    // Exact durable sends reject source batches before preparation. The sole
    // logical payload chooses one transport branch; captioned media is a media attempt.
    // Keep this resolver correct for independent batch callers: heterogeneous
    // batches require every concrete branch plus whole-batch reconciliation.
    const requiredKinds = params.requirements.batch
      ? unknownSendReconciliationKinds.filter((kind) => params.requirements?.[kind] === true)
      : unknownSendReconciliationKinds
          .toReversed()
          .filter((kind) => params.requirements?.[kind] === true)
          .slice(0, 1);
    if (
      supportedKinds !== undefined &&
      requiredKinds.some((requiredKind) => supportedKinds[requiredKind] !== true)
    ) {
      return {
        ok: false,
        reason: "capability_mismatch",
        capability: "reconcileUnknownSend",
      };
    }
  }

  return {
    ok: true,
    automaticUnknownSendReconciliation:
      messageDurableFinal?.automaticUnknownSendReconciliation === true,
  };
}

function createPluginHandler(
  params: ChannelHandlerParams & {
    outbound?: ChannelOutboundAdapter;
    message?: ChannelMessageAdapterShape;
  },
): ChannelHandler | null {
  const outbound = params.outbound;
  const messageText = params.message?.send?.text;
  const messageMedia = params.message?.send?.media;
  const messagePayload = params.message?.send?.payload;
  const messageLifecycle = params.message?.send?.lifecycle;
  const durableFinal = params.message?.durableFinal;
  const supportsUnknownSendKind = (kind: ChannelMessageSendAttemptKind): boolean =>
    !params.requiredUnknownSendReconciliation ||
    durableFinal?.capabilities?.reconcileUnknownSend !== true ||
    durableFinal.reconcileUnknownSendKinds === undefined ||
    durableFinal.reconcileUnknownSendKinds[kind] === true;
  const assertUnknownSendReconciliationKind = (kind: ChannelMessageSendAttemptKind): void => {
    if (!supportsUnknownSendKind(kind)) {
      throw new Error(
        `Required durable message send became unsupported after outbound transforms: ${kind} unknown-send reconciliation is unavailable for ${params.channel}`,
      );
    }
  };
  if (!messageText && !outbound?.sendText) {
    return null;
  }
  const baseCtx = {
    cfg: params.cfg,
    to: params.to,
    sessionKey: params.sessionKey,
    accountId: params.accountId,
    replyToId: params.replyToId,
    replyToIdSource: undefined,
    replyToMode: params.replyToMode,
    formatting: params.formatting,
    threadId: params.threadId,
    identity: params.identity,
    gifPlayback: params.gifPlayback,
    forceDocument: params.forceDocument,
    deps: params.deps,
    silent: params.silent,
    signal: params.abortSignal,
    abortSignal: params.abortSignal,
    mediaAccess: params.mediaAccess,
    mediaLocalRoots: params.mediaAccess?.localRoots,
    mediaReadFile: params.mediaAccess?.readFile,
    gatewayClientScopes: params.gatewayClientScopes,
    conversationReadOrigin: params.conversationReadOrigin,
    deliveryQueueId: params.deliveryQueueId,
    preparedMessageId: params.preparedMessageId,
    assertDirectAdapterHandoff: params.assertDirectAdapterHandoff,
    onPlatformSendDispatch: params.onPlatformSendDispatch,
    onDeliveryResult: params.onDeliveryResult,
  };
  const sendText = outbound?.sendText;
  const sendMedia = outbound?.sendMedia;
  // Adapters may ignore the context callback; the core handoff must still fence
  // closed turn authority before transport code can run.
  const dispatchToAdapter = async <T>(
    route: PlatformSendRoute,
    send: () => Promise<T>,
  ): Promise<T> => {
    await params.onPlatformSendStart?.(route);
    let preparationFailure: { error: unknown } | undefined;
    try {
      await params.onDirectAdapterHandoff?.();
    } catch (error) {
      preparationFailure = { error };
    }
    // Keep the final authority check and adapter invocation in one synchronous
    // call stack. An awaited callback leaves a microtask gap where custody can
    // change after validation but before recipient-visible transport code runs.
    const initiate = () => {
      assertOutboundHandoffCurrent(params.assertDirectAdapterHandoff);
      // Retirement is terminal even when preparation failed before reaching this handoff.
      if (preparationFailure) {
        throw preparationFailure.error;
      }
      const continuationClaim = claimActiveContinuationEffect({
        effectKind: "channel_egress",
        conflictScopeKey: `channel:${params.channel}:${params.to}`,
        payload: {
          channel: params.channel,
          to: params.to,
          kind: "kind" in route ? route.kind : undefined,
          text: "text" in route ? route.text : undefined,
          mediaUrl: "mediaUrl" in route ? route.mediaUrl : undefined,
        },
        routeHint: {
          agentId: params.agentId,
          sessionKey: params.sessionKey,
        },
      });
      return send().then(
        (result) => {
          completeActiveContinuationEffect(continuationClaim, "confirmed_succeeded");
          return result;
        },
        (err: unknown) => {
          recordActiveContinuationTimeoutBarrier(continuationClaim);
          throw err;
        },
      );
    };
    return params.withDirectAdapterHandoff
      ? await params.withDirectAdapterHandoff(initiate)
      : await initiate();
  };
  // A prepared transport id identifies one atomic platform message. Splitting it
  // would either reuse the id or leave later chunks outside reply correlation.
  const chunker = baseCtx.preparedMessageId ? null : (outbound?.chunker ?? null);
  const chunkerMode = outbound?.chunkerMode;
  const onMessageDeliveryResult = params.onDeliveryResult
    ? async (result: ChannelMessageSendResult): Promise<void> => {
        await params.onDeliveryResult?.(normalizeChannelMessageSendResult(params.channel, result));
      }
    : undefined;
  const sendMessage = async <TContext extends ChannelMessageSendAttemptContext>(
    ctx: TContext,
    send: ((ctx: TContext) => Promise<ChannelMessageSendResult>) | undefined,
    fallback: (
      ctx: Omit<TContext, "onDeliveryResult"> & {
        onDeliveryResult: typeof params.onDeliveryResult;
      },
    ) => Promise<OutboundDeliveryResult>,
  ): Promise<OutboundDeliveryResult> => {
    assertUnknownSendReconciliationKind(ctx.kind);
    if (!send) {
      return dispatchToAdapter(ctx, () =>
        fallback({ ...ctx, onDeliveryResult: params.onDeliveryResult }),
      );
    }
    if (!messageLifecycle) {
      return normalizeChannelMessageSendResult(
        params.channel,
        await dispatchToAdapter(ctx, () => send(ctx)),
      );
    }
    let attemptToken: unknown;
    let result: ChannelMessageSendResult;
    let afterCommit: OutboundDeliveryCommitHook | undefined;
    try {
      attemptToken = await messageLifecycle.beforeSendAttempt?.(ctx);
      result = await dispatchToAdapter(ctx, () => send(ctx));
      if (result.outcome !== "not_sent") {
        const successCtx = {
          ...ctx,
          result,
          ...(attemptToken !== undefined ? { attemptToken } : {}),
        };
        try {
          await messageLifecycle.afterSendSuccess?.(successCtx);
        } catch (successHookError: unknown) {
          log.warn(
            `channel message send success hook failed after platform send; preserving send result: ${formatErrorMessage(successHookError)}`,
          );
        }
        if (messageLifecycle.afterCommit) {
          afterCommit = async () => {
            await messageLifecycle.afterCommit?.(successCtx);
          };
        }
      }
    } catch (error: unknown) {
      try {
        await messageLifecycle.afterSendFailure?.({
          ...ctx,
          error,
          ...(attemptToken !== undefined ? { attemptToken } : {}),
        });
      } catch (cleanupError: unknown) {
        log.warn(
          `channel message send failure cleanup failed; preserving original send error: ${formatErrorMessage(cleanupError)}`,
        );
      }
      throw error;
    }
    return attachOutboundDeliveryCommitHook(
      normalizeChannelMessageSendResult(params.channel, result),
      afterCommit,
    );
  };
  const resolveCtx = (overrides?: OutboundMessageSendOverrides) => ({
    ...baseCtx,
    replyToId: overrides && "replyToId" in overrides ? overrides.replyToId : baseCtx.replyToId,
    replyToIdSource:
      overrides && "replyToIdSource" in overrides
        ? overrides.replyToIdSource
        : baseCtx.replyToIdSource,
    threadId: overrides && "threadId" in overrides ? overrides.threadId : baseCtx.threadId,
    audioAsVoice: overrides?.audioAsVoice,
    deliveryPartIndex: overrides?.deliveryPartIndex,
    deliveryPartCount: overrides?.deliveryPartCount,
    preparedMessageId:
      overrides?.deliveryPartIndex === undefined || overrides.deliveryPartIndex === 0
        ? baseCtx.preparedMessageId
        : undefined,
    formatting:
      overrides && "formatting" in overrides
        ? { ...baseCtx.formatting, ...overrides.formatting }
        : baseCtx.formatting,
  });
  const resolveMessageCtx = (overrides?: OutboundMessageSendOverrides) => ({
    ...resolveCtx(overrides),
    onDeliveryResult: onMessageDeliveryResult,
  });
  return {
    chunker,
    chunkerMode,
    chunkedTextFormatting: outbound?.chunkedTextFormatting,
    textChunkLimit: outbound?.textChunkLimit,
    extractMarkdownImages: outbound?.extractMarkdownImages === true ? true : undefined,
    preserveMarkdownDetails:
      outbound?.preserveMarkdownDetails?.({
        cfg: params.cfg,
        accountId: params.accountId,
      }) === true,
    // sendFormattedMedia is a first-class media sender (deliver-core prefers it
    // over sendMedia), so leaving it out here silently drops media for
    // formatted-only adapters and records the fallback as a plain sent text.
    supportsMedia: Boolean(messageMedia ?? sendMedia ?? outbound?.sendFormattedMedia),
    // Whole media payloads are optional; keep exact media-only reconciliation
    // on its declared transport even when a fallback payload method exists.
    supportsMediaPayload:
      outbound?.sendPayloadGroupsMedia === true &&
      (durableFinal?.capabilities ?? outbound?.deliveryCapabilities?.durableFinal)?.payload ===
        true &&
      supportsUnknownSendKind("payload"),
    sanitizeText: outbound?.sanitizeText
      ? (payload) =>
          outbound.sanitizeText!({
            text: payload.text ?? "",
            payload,
            cfg: params.cfg,
            accountId: params.accountId,
          })
      : undefined,
    normalizePayload: outbound?.normalizePayload
      ? (payload) =>
          outbound.normalizePayload!({
            payload,
            cfg: params.cfg,
            accountId: params.accountId,
          })
      : undefined,
    normalizePayloadBatch: outbound?.normalizePayloadBatch
      ? (payloads) => {
          const normalized = outbound.normalizePayloadBatch!({
            payloads,
            cfg: params.cfg,
            accountId: params.accountId,
          });
          return payloads.flatMap((entry, index) => {
            const payload = normalized[index];
            return payload ? [{ ...entry, payload }] : [];
          });
        }
      : undefined,
    sendTextOnlyErrorPayloads: outbound?.sendTextOnlyErrorPayloads === true,
    presentationCapabilities: outbound?.resolvePresentationCapabilities
      ? outbound.resolvePresentationCapabilities({
          cfg: params.cfg,
          accountId: params.accountId,
          formatting: params.formatting,
        })
      : outbound?.presentationCapabilities,
    renderPresentation: outbound?.renderPresentation
      ? async (payload, sourcePresentation) => {
          // The delivery owner already normalized/adapted this; cloning drops fallback fragments.
          const presentation = payload.presentation;
          if (!presentation) {
            return payload;
          }
          const ctx: ChannelOutboundPayloadContext = {
            ...resolveCtx({
              replyToId: payload.replyToId ?? baseCtx.replyToId,
              threadId: baseCtx.threadId,
              audioAsVoice: payload.audioAsVoice,
            }),
            text: payload.text ?? "",
            mediaUrl: payload.mediaUrl,
            payload,
          };
          return await outbound.renderPresentation!({
            payload,
            presentation,
            sourcePresentation,
            ctx,
          });
        }
      : undefined,
    pinDeliveredMessage: outbound?.pinDeliveredMessage
      ? async (delivery) => outbound.pinDeliveredMessage!({ cfg: params.cfg, ...delivery })
      : undefined,
    afterDeliverPayload: outbound?.afterDeliverPayload
      ? async (delivery) => outbound.afterDeliverPayload!({ cfg: params.cfg, ...delivery })
      : undefined,
    adoptTargetFromDelivery: outbound?.adoptTargetFromDelivery
      ? (delivery) => outbound.adoptTargetFromDelivery!({ cfg: params.cfg, ...delivery })
      : undefined,
    shouldSkipPlainTextSanitization: outbound?.shouldSkipPlainTextSanitization
      ? (payload) => outbound.shouldSkipPlainTextSanitization!({ payload })
      : undefined,
    resolveEffectiveTextChunkLimit: outbound?.resolveEffectiveTextChunkLimit
      ? ({ fallbackLimit, formatting }) =>
          outbound.resolveEffectiveTextChunkLimit!({
            cfg: params.cfg,
            accountId: params.accountId ?? undefined,
            fallbackLimit,
            formatting,
          })
      : undefined,
    sendPayload:
      messagePayload || outbound?.sendPayload
        ? (payload, overrides) =>
            sendMessage(
              {
                ...resolveMessageCtx(overrides),
                kind: "payload",
                text: payload.text ?? "",
                mediaUrl: payload.mediaUrl,
                payload,
              },
              messagePayload,
              (ctx) => outbound!.sendPayload!(ctx),
            )
        : undefined,
    sendFormattedText: outbound?.sendFormattedText
      ? async (text, overrides) => {
          const formattedCtx = {
            ...resolveCtx(overrides),
            text,
          };
          assertUnknownSendReconciliationKind("text");
          return await dispatchToAdapter(formattedCtx, () =>
            outbound.sendFormattedText!(formattedCtx),
          );
        }
      : undefined,
    sendFormattedMedia: outbound?.sendFormattedMedia
      ? async (caption, mediaUrl, overrides) => {
          const formattedCtx = {
            ...resolveCtx(overrides),
            text: caption,
            mediaUrl,
          };
          assertUnknownSendReconciliationKind("media");
          return await dispatchToAdapter(formattedCtx, () =>
            outbound.sendFormattedMedia!(formattedCtx),
          );
        }
      : undefined,
    sendText: (text, overrides) =>
      sendMessage({ ...resolveMessageCtx(overrides), kind: "text", text }, messageText, sendText!),
    buildTargetRef: (overrides?: OutboundMessageSendOverrides): ChannelOutboundTargetRef => ({
      channel: params.channel,
      to: params.to,
      accountId: params.accountId ?? undefined,
      threadId: overrides?.threadId ?? baseCtx.threadId,
    }),
    sendMedia: (caption, mediaUrl, overrides) =>
      sendMessage(
        { ...resolveMessageCtx(overrides), kind: "media", text: caption, mediaUrl },
        messageMedia,
        sendMedia ?? sendText!,
      ),
  };
}

function normalizeChannelMessageSendResult(
  channel: string,
  result: ChannelMessageSendResult,
): OutboundDeliveryResult {
  return {
    ...result,
    channel,
    messageId:
      result.messageId ??
      result.receipt.primaryPlatformMessageId ??
      result.receipt.platformMessageIds[0] ??
      "",
    receipt: result.receipt,
  };
}
