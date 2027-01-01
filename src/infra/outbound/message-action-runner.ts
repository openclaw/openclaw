import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { resolveAgentWorkspaceDir, resolveSessionAgentId } from "../../agents/agent-scope.js";
import type { AgentToolResult } from "../../agents/runtime/index.js";
import {
  readStringArrayParam,
  readToolStringParam,
  jsonResult,
  textResult,
} from "../../agents/tools/common.js";
import {
  appendReplyMediaFailures,
  getReplyPayloadMetadata,
} from "../../auto-reply/reply-payload.js";
import { isFencedProviderReadAction } from "../../channels/plugins/message-action-dispatch.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { ChannelId } from "../../channels/plugins/types.public.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { withSessionTranscriptWriteAssertion } from "../../config/sessions/transcript-write-context.js";
import { resolveAgentScopedOutboundMediaAccess } from "../../media/read-capability.js";
import { readBooleanParam } from "../../plugin-sdk/boolean-param.js";
import { hasPollCreationParams } from "../../poll-params.js";
import { normalizeOptionalAccountId } from "../../routing/account-id.js";
import { withChannelReadAuthority } from "../../shared/channel-read-authority.js";
import { CLAWHUB_RECOMMENDATIONS_CHANNEL_DATA_KEY } from "../../shared/clawhub-recommendations.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import { INTERNAL_MESSAGE_CHANNEL, normalizeMessageChannel } from "../../utils/message-channel.js";
import { formatErrorMessage, toErrorObject } from "../errors.js";
import { throwIfAborted } from "./abort.js";
import {
  listConfiguredMessageChannels,
  resolveMessageChannelSelection,
} from "./channel-selection.js";
import { OutboundHandoffRejectedError } from "./deliver-handoff.js";
import { shouldUseInternalSourceReplySink } from "./internal-source-reply.js";
import { validateExplicitMessageAccountSelection } from "./message-account-selection.js";
import {
  messageActionRequesterMediaContext,
  resolveMessageActionOutcome,
  type MessageActionInput,
  type MessageActionResult,
  type ResolvedActionContext,
} from "./message-action-contracts.js";
import { MessageActionDeniedError } from "./message-action-denial.js";
import {
  beforeMessageDeliveryAttempt,
  executeMessagePlugin,
  executeMessagePoll,
} from "./message-action-execution.js";
import {
  collectActionMediaSourceHints,
  hydrateAttachmentParamsForAction,
  waitForLocalMessageMedia,
  normalizeSandboxMediaParams,
  parseJsonMessageParam,
  rejectExecLooseningControls,
  requirePresentationTableCaptions,
  resolveAttachmentMediaPolicy,
  resolveExtraActionMediaSourceParamKeysAsync,
} from "./message-action-params.js";
import {
  captureMessageDeliveryAuthority,
  prepareMessageRoute,
  resolveMessageTarget,
  withMessageTargetPreparation,
} from "./message-action-routing.js";
import { withSendNormalization } from "./message-action-send-payload.js";
import { buildMessagePayload, executeMessageSend } from "./message-action-send.js";
import { resolveNativeActionTarget } from "./message-action-spec.js";
import { resolveActionDeliveryThread } from "./message-action-threading.js";
import {
  enforceMessageActionAllowlist,
  resolveEffectiveMessageToolsConfig,
} from "./outbound-policy.js";
import { getRuntimeVisibleChannelPlugin } from "./runtime-visible-channels.js";

const loadInternalSourceReplyPersistence = createLazyRuntimeModule(
  () => import("../../gateway/internal-source-reply-persistence.js"),
);
const loadClawHubRecommendations = createLazyRuntimeModule(
  () => import("./clawhub-recommendations.js"),
);

export function getToolResult(result: MessageActionResult): AgentToolResult<unknown> | undefined {
  const toolResult = "toolResult" in result ? result.toolResult : undefined;
  if (result.kind !== "send" || !result.accountId) {
    return toolResult;
  }
  const response = toolResult ?? jsonResult(result.payload);
  return {
    ...response,
    details: { ...asOptionalRecord(response.details), accountId: result.accountId },
  };
}

async function handleBroadcastAction(
  input: MessageActionInput,
  params: Record<string, unknown>,
): Promise<MessageActionResult> {
  const broadcastEnabled =
    resolveEffectiveMessageToolsConfig({ cfg: input.cfg, agentId: input.agentId })?.broadcast
      ?.enabled !== false;
  if (!broadcastEnabled) {
    throw new MessageActionDeniedError(
      "Broadcast is disabled. Set tools.message.broadcast.enabled to true.",
      "message_broadcast_disabled",
      "message-broadcast:enabled",
    );
  }
  const rawTargets = readStringArrayParam(params, "targets", { required: true });
  const channelHint = readToolStringParam(params, "channel");
  const explicitAccountId = await validateExplicitMessageAccountSelection({
    cfg: input.cfg,
    accountId: readToolStringParam(params, "accountId"),
    checkResolvedAccount: false,
  });
  if (input.broadcastAccountPlan && input.broadcastAccountPlan.accountId !== explicitAccountId) {
    throw new Error("Broadcast account plan does not match the requested account.");
  }
  let targetChannels: Array<{ channel: ChannelId; plugin?: ChannelPlugin }>;
  if (channelHint && normalizeOptionalLowercaseString(channelHint) !== "all") {
    targetChannels = [
      await resolveMessageChannelSelection({
        cfg: input.cfg,
        channel: channelHint,
        fallbackChannel: input.toolContext?.currentChannelProvider,
        agentId: input.agentId,
      }),
    ];
  } else {
    const channels = input.broadcastAccountPlan
      ? input.broadcastAccountPlan.candidateChannels
      : await listConfiguredMessageChannels(input.cfg);
    targetChannels = channels.map((channel) => ({
      channel,
      plugin: getRuntimeVisibleChannelPlugin(channel),
    }));
  }
  if (targetChannels.length === 0) {
    throw new Error("Broadcast requires at least one configured channel.");
  }
  const results: Extract<MessageActionResult, { kind: "broadcast" }>["payload"]["results"] = [];
  const parentIdempotencyKey = input.messageActionAuthorization?.scheduled
    ? normalizeOptionalString(params.idempotencyKey)
    : undefined;
  const hasAcceptedResult = () =>
    !input.dryRun && results.some((result) => result.ok || result.sentBeforeError);
  const errorSentBefore = (error: unknown): boolean =>
    error !== null &&
    typeof error === "object" &&
    (error as { sentBeforeError?: unknown }).sentBeforeError === true;
  const captureInterruption = (): Error | undefined => {
    try {
      throwIfAborted(input.abortSignal);
      input.assertDirectAdapterHandoff?.();
    } catch (interruption) {
      return toErrorObject(interruption, "Message action interrupted");
    }
    return undefined;
  };
  let interrupted = false;
  for (const { channel: targetChannel, plugin: targetChannelPlugin } of targetChannels) {
    for (const target of rawTargets) {
      const receiptDiscriminator = `broadcast:${results.length}`;
      const hadAcceptedResult = !interrupted && hasAcceptedResult();
      if (!interrupted) {
        try {
          throwIfAborted(input.abortSignal);
          input.assertDirectAdapterHandoff?.();
        } catch (err) {
          if (!hadAcceptedResult) {
            throw err;
          }
          interrupted = true;
        }
      }
      if (interrupted) {
        results.push({
          channel: targetChannel,
          to: target,
          ok: false,
          attempted: false,
          error: "Broadcast canceled before this target was attempted.",
        });
        continue;
      }
      try {
        const targetAccountId = await validateExplicitMessageAccountSelection({
          cfg: input.cfg,
          channel: targetChannel,
          accountId: explicitAccountId,
        });
        const targetArgs: Record<string, unknown> = { to: target };
        const resolved = await withMessageTargetPreparation(
          input.assertDirectAdapterHandoff,
          () =>
            resolveMessageTarget({
              cfg: input.cfg,
              channel: targetChannel,
              action: "send",
              args: targetArgs,
              accountId: targetAccountId,
              lookupRestrictions: input.telegramPostingRestrictions,
              plugin: targetChannelPlugin,
            }),
          input.abortSignal,
        );
        if (!resolved) {
          throw new Error("Broadcast target resolution unexpectedly deferred.");
        }
        const sendResult = await runMessageAction({
          ...input,
          action: "send",
          params: {
            ...params,
            channel: targetChannel,
            target: resolved.to,
            ...(parentIdempotencyKey
              ? { idempotencyKey: `${parentIdempotencyKey}:${receiptDiscriminator}` }
              : {}),
          },
        });
        const outcome = resolveMessageActionOutcome(sendResult, "Broadcast");
        const entry: (typeof results)[number] = {
          channel: targetChannel,
          to: resolved.to,
          ...outcome,
          payload: sendResult.kind === "send" ? sendResult.payload : undefined,
          result: sendResult.kind === "send" ? sendResult.sendResult : undefined,
        };
        const interruption = outcome.ok ? undefined : captureInterruption();
        if (interruption) {
          if (!hadAcceptedResult && !outcome.ok && !outcome.sentBeforeError) {
            throw interruption;
          }
          interrupted = true;
        }
        results.push(entry);
      } catch (err) {
        if (err instanceof MessageActionDeniedError) {
          input.onActionDenied?.(err, targetChannel, receiptDiscriminator);
        }
        const interruption =
          err instanceof OutboundHandoffRejectedError ? err : captureInterruption();
        let sentBeforeError: boolean | undefined;
        if (interruption) {
          sentBeforeError = errorSentBefore(err);
          if (!hadAcceptedResult && !sentBeforeError) {
            throw err;
          }
          interrupted = true;
        }
        results.push({
          channel: targetChannel,
          to: target,
          ok: false,
          ...(interruption && !sentBeforeError && err instanceof OutboundHandoffRejectedError
            ? {
                attempted: false as const,
                error: "Broadcast canceled before this target was attempted.",
              }
            : {
                error: formatErrorMessage(err),
                ...((sentBeforeError ?? errorSentBefore(err))
                  ? { sentBeforeError: true as const }
                  : {}),
              }),
        });
      }
    }
  }
  return {
    kind: "broadcast",
    channel:
      targetChannels[0]?.channel ?? normalizeOptionalLowercaseString(channelHint) ?? "unknown",
    action: "broadcast",
    handledBy: input.dryRun ? "dry-run" : "core",
    payload: { results },
    dryRun: Boolean(input.dryRun),
  };
}

async function handleInternalSourceReplySendAction(
  input: MessageActionInput,
  params: Record<string, unknown>,
): Promise<MessageActionResult> {
  throwIfAborted(input.abortSignal);
  const dryRun = Boolean(input.dryRun ?? readBooleanParam(params, "dryRun"));
  const agentId = input.agentId;
  let recommendations:
    | Awaited<
        ReturnType<typeof import("./clawhub-recommendations.js").resolveClawHubRecommendations>
      >
    | undefined;
  if (params.clawhub !== undefined) {
    if (
      normalizeMessageChannel(input.toolContext?.currentChannelProvider) !==
      INTERNAL_MESSAGE_CHANNEL
    ) {
      throw new Error("ClawHub recommendation cards require the current Control UI conversation.");
    }
    const { resolveClawHubRecommendations } = await loadClawHubRecommendations();
    recommendations = await resolveClawHubRecommendations({
      request: params.clawhub,
      config: input.cfg,
      agentId,
      workspaceDir:
        input.workspaceDir ?? (agentId ? resolveAgentWorkspaceDir(input.cfg, agentId) : undefined),
    });
    throwIfAborted(input.abortSignal);
    if (
      !recommendations.appReplyText &&
      recommendations.cards.length === 0 &&
      !normalizeOptionalString(params.message) &&
      !normalizeOptionalString(params.caption)
    ) {
      params.message = recommendations.text;
    }
  }
  const mediaSources = collectActionMediaSourceHints(params, [], { structuredAttachments: "all" });
  await waitForLocalMessageMedia({
    ...input,
    sources: mediaSources,
    assertCurrent: input.assertDirectAdapterHandoff,
  });
  const mediaAccess =
    input.mediaAccess ??
    resolveAgentScopedOutboundMediaAccess({
      cfg: input.cfg,
      agentId,
      workspaceDir: input.workspaceDir,
      mediaSources,
      ...messageActionRequesterMediaContext(input),
      messageProvider: input.sessionKey ? undefined : INTERNAL_MESSAGE_CHANNEL,
      accountId: input.sessionKey ? input.requesterAccountId : undefined,
    });
  const sandboxMediaReadFile = input.workspaceMediaAccess?.readFile
    ? mediaAccess.readFile
    : undefined;
  await hydrateAttachmentParamsForAction({
    cfg: input.cfg,
    channel: INTERNAL_MESSAGE_CHANNEL,
    args: params,
    action: "send",
    dryRun,
    mediaPolicy: resolveAttachmentMediaPolicy({
      sandboxRoot: input.sandboxRoot,
      sandboxContainerWorkdir: input.sandboxContainerWorkdir,
      mediaAccess,
      mediaReadFile: sandboxMediaReadFile,
    }),
  });
  const sourceReply = await buildMessagePayload({
    actionParams: params,
    input,
    agentId,
    appendedReplyText: recommendations?.appReplyText,
    resolvedChannelData: recommendations?.cards.length
      ? {
          ...asOptionalRecord(params.channelData),
          [CLAWHUB_RECOMMENDATIONS_CHANNEL_DATA_KEY]: recommendations.cards,
        }
      : undefined,
  });
  let sourceReplyPayload = sourceReply.payload;
  const requestedMediaCount =
    resolveSendableOutboundReplyParts(sourceReplyPayload).mediaUrls.length;
  if (!dryRun && requestedMediaCount > 0) {
    const workspaceDir =
      input.workspaceDir ??
      mediaAccess.workspaceDir ??
      (agentId ? resolveAgentWorkspaceDir(input.cfg, agentId) : undefined);
    if (!workspaceDir) {
      throw new Error("Current-source media requires an agent workspace.");
    }
    const { createReplyMediaPathNormalizer } =
      await import("../../auto-reply/reply/reply-media-paths.js");
    sourceReplyPayload = await createReplyMediaPathNormalizer({
      cfg: input.cfg,
      sessionKey: input.sessionKey,
      agentId,
      workspaceDir,
      messageProvider: INTERNAL_MESSAGE_CHANNEL,
      requesterSenderId: input.requesterSenderId ?? undefined,
      requesterSenderName: input.requesterSenderName ?? undefined,
      requesterSenderUsername: input.requesterSenderUsername ?? undefined,
      requesterSenderE164: input.requesterSenderE164 ?? undefined,
      mediaAccess,
      workspaceMediaAccess: input.workspaceMediaAccess,
      htmlPublication: "explicit",
      sandboxRoot: input.sandboxRoot,
      sandboxContainerWorkdir: input.sandboxContainerWorkdir,
    })(sourceReplyPayload);
    if (
      resolveSendableOutboundReplyParts(sourceReplyPayload).mediaUrls.length !== requestedMediaCount
    ) {
      const failureMessage = appendReplyMediaFailures(
        undefined,
        getReplyPayloadMetadata(sourceReplyPayload)?.assistantMediaFailures ?? [],
      );
      throw new Error(
        failureMessage
          ? `Current-source media could not be staged.\n${failureMessage}`
          : "Current-source media could not be staged. Use an accessible URL, a file inside the agent workspace, or the buffer field.",
      );
    }
  }
  const sourceReplyMediaUrls = resolveSendableOutboundReplyParts(sourceReplyPayload).mediaUrls;
  const sourceReplyMessage = sourceReplyPayload.text ?? sourceReply.message;
  const idempotencyKey = normalizeOptionalString(params.idempotencyKey);
  let persistedTranscriptOwner = false;
  if (!dryRun) {
    await beforeMessageDeliveryAttempt(input);
  }
  if (!dryRun && input.sessionId) {
    const sessionKey = input.sourceReplySessionKey;
    if (!sessionKey) {
      throw new Error("Internal source reply requires a session key");
    }
    const { persistInternalSourceReply } = await loadInternalSourceReplyPersistence();
    const persist = () =>
      persistInternalSourceReply({
        cfg: input.cfg,
        sessionKey,
        expectedSessionId: input.sessionId,
        agentId: input.agentId ?? resolveSessionAgentId({ sessionKey, config: input.cfg }),
        payload: sourceReplyPayload,
        idempotencyKey,
        runId: input.runId,
        sourceReplyFinal: input.sourceReplyFinal,
        toolCallId: input.sourceReplyToolCallId,
        sourceTurnId: input.messageActionAuthorization?.toolContext?.currentSourceTurnId,
      });
    if (
      input.messageActionAuthorization?.scheduled ||
      input.messageActionAuthorization?.deliveryAttempt
    ) {
      await withSessionTranscriptWriteAssertion(
        {
          agentId: input.agentId ?? resolveSessionAgentId({ sessionKey, config: input.cfg }),
          sessionKey,
          sessionId: input.sessionId,
          storePath: resolveSessionStorePathCore(input.cfg.session?.store, { agentId }),
        },
        captureMessageDeliveryAuthority(input),
        persist,
      );
    } else {
      await persist();
    }
    persistedTranscriptOwner = true;
  }
  const payload = {
    status: "ok",
    deliveryStatus: dryRun ? "dry_run" : "sent",
    channel: INTERNAL_MESSAGE_CHANNEL,
    target: "current-run",
    sourceReplyDeliveryMode: input.sourceReplyDeliveryMode,
    ...(persistedTranscriptOwner && idempotencyKey ? { idempotencyKey } : {}),
    ...(persistedTranscriptOwner ? { sourceReplyTranscriptOwner: true as const } : {}),
    ...(dryRun ? {} : { sourceReplySink: "internal-ui" as const }),
    sourceReply: sourceReplyPayload,
    ...(sourceReplyMessage ? { message: sourceReplyMessage } : {}),
    ...(sourceReplyMediaUrls[0] ? { mediaUrl: sourceReplyMediaUrls[0] } : {}),
    ...(sourceReplyMediaUrls.length ? { mediaUrls: sourceReplyMediaUrls } : {}),
    dryRun,
  };
  const sink = payload.sourceReplySink ? ` via ${payload.sourceReplySink}` : "";
  const receipt = input.sourceReplyTranscriptOnly
    ? payload.dryRun
      ? "Prepared reply for the current chat history."
      : `Recorded reply in the current chat history${sink}. This send did not deliver it to an external channel.`
    : `${payload.dryRun ? "Prepared" : "Sent"} visible reply to the current source conversation${sink}.`;
  const recommendationSummary = recommendations?.text;
  const { sourceReplyDeliveryMode, ...details } = payload;
  const toolResult = textResult(
    `${receipt}${recommendationSummary ? `\n${recommendationSummary}` : ""}`,
    {
      ...details,
      ...(sourceReplyDeliveryMode ? { sourceReplyDeliveryMode } : {}),
    },
  );
  return withSendNormalization(
    {
      kind: "send",
      channel: INTERNAL_MESSAGE_CHANNEL,
      action: "send",
      to: "current-run",
      handledBy: "internal-source",
      payload,
      toolResult,
      dryRun,
    },
    sourceReply.normalization,
  );
}

export async function runMessageAction(
  actionInput: MessageActionInput,
): Promise<MessageActionResult> {
  const input = {
    ...actionInput,
    sourceReplySessionKey: actionInput.sourceReplySessionKey ?? actionInput.sessionKey,
  };
  throwIfAborted(input.abortSignal);
  const cfg = input.cfg;
  let params = { ...input.params };
  const resolvedAgentId =
    input.agentId ??
    (input.sourceReplySessionKey
      ? resolveSessionAgentId({ sessionKey: input.sourceReplySessionKey, config: cfg })
      : undefined);
  parseJsonMessageParam(params, "presentation");
  requirePresentationTableCaptions(params);
  rejectExecLooseningControls(params);
  parseJsonMessageParam(params, "delivery");
  parseJsonMessageParam(params, "interactive");

  const action = input.action;
  enforceMessageActionAllowlist({
    cfg,
    agentId: resolvedAgentId,
    action,
  });
  if (params.clawhub !== undefined && action !== "send") {
    throw new Error('ClawHub recommendations require action="send".');
  }
  if (action === "broadcast") {
    return handleBroadcastAction({ ...input, agentId: resolvedAgentId }, params);
  }
  if (action === "send" && hasPollCreationParams(params)) {
    throw new Error('Poll fields require action "poll"; use action "poll" instead of "send".');
  }
  if (
    await shouldUseInternalSourceReplySink(
      { ...input, sessionKey: input.sourceReplySessionKey },
      params,
    )
  ) {
    return handleInternalSourceReplySendAction({ ...input, agentId: resolvedAgentId }, params);
  }
  if (params.clawhub !== undefined) {
    throw new Error(
      'ClawHub recommendation cards require action="send" to the current Control UI conversation; omit channel and target.',
    );
  }

  const source = input.messageActionAuthorization?.channelReadSource;
  const requestedChannel = normalizeOptionalLowercaseString(params.channel);
  if (
    source &&
    isFencedProviderReadAction(action) &&
    (!requestedChannel || requestedChannel === source.toolContext.currentChannelProvider)
  ) {
    const account = readToolStringParam(params, "accountId") ?? input.defaultAccountId;
    if (
      account &&
      normalizeOptionalAccountId(account) !== normalizeOptionalAccountId(source.requesterAccountId)
    ) {
      throw new Error("Explicit account does not match the trusted current account.");
    }
    params.accountId = source.requesterAccountId;
    input.toolContext = { ...source.toolContext };
    input.messageActionAuthorization = {
      ...input.messageActionAuthorization,
      ...source,
      toolContext: input.toolContext,
    };
  }
  const route = await prepareMessageRoute({
    input,
    actionParams: params,
    agentId: resolvedAgentId,
  });
  const result = await withChannelReadAuthority(
    route.assertReadAuthorityCurrent,
    async () => {
      let runInThread: Awaited<ReturnType<typeof hydrateAttachmentParamsForAction>>;
      const context = await withMessageTargetPreparation(
        route.assertTargetAuthorityCurrent ?? input.assertDirectAdapterHandoff,
        async (): Promise<ResolvedActionContext> => {
          params = route.params;
          const { channel, channelPlugin, accountId, dryRun, defersExternalTargetResolution } =
            route;

          const extraActionMediaSourceParamKeys = await resolveExtraActionMediaSourceParamKeysAsync(
            {
              cfg,
              action,
              args: params,
              channel,
              accountId,
              sessionKey: input.sessionKey,
              sessionId: input.sessionId,
              agentId: resolvedAgentId,
              requesterSenderId: input.requesterSenderId,
              senderIsOwner: input.senderIsOwner,
            },
          );
          (route.assertTargetAuthorityCurrent ?? input.assertDirectAdapterHandoff)?.();
          const structuredAttachmentMode = action === "send" ? "all" : "selected";
          const mediaSources = collectActionMediaSourceHints(
            params,
            extraActionMediaSourceParamKeys,
            {
              structuredAttachments: structuredAttachmentMode,
            },
          );
          await waitForLocalMessageMedia({
            ...input,
            sources: mediaSources,
            assertCurrent: route.assertTargetAuthorityCurrent ?? input.assertDirectAdapterHandoff,
          });

          const mediaAccess =
            input.mediaAccess ??
            resolveAgentScopedOutboundMediaAccess({
              cfg,
              agentId: resolvedAgentId,
              mediaSources,
              ...messageActionRequesterMediaContext(input),
              messageProvider: input.sessionKey ? undefined : channel,
              accountId: input.sessionKey ? (input.requesterAccountId ?? accountId) : accountId,
            });
          const sandboxMediaReadFile = input.workspaceMediaAccess?.readFile
            ? mediaAccess.readFile
            : undefined;
          const mediaPolicy = resolveAttachmentMediaPolicy({
            sandboxRoot: input.sandboxRoot,
            sandboxContainerWorkdir: input.sandboxContainerWorkdir,
            mediaAccess,
            mediaReadFile: sandboxMediaReadFile,
          });

          await normalizeSandboxMediaParams({
            args: params,
            mediaPolicy,
            extraParamKeys: extraActionMediaSourceParamKeys,
            structuredAttachments: structuredAttachmentMode,
          });
          const gateway = input.gateway;
          const preserveSendBuffer =
            action === "send" &&
            Boolean(gateway) &&
            (channelPlugin.actions?.resolveExecutionMode?.({
              action: "send",
              args: params,
            }) === "gateway" ||
              channelPlugin.outbound?.deliveryMode === "gateway");

          const hydrateActionAttachmentParams = () =>
            hydrateAttachmentParamsForAction({
              cfg,
              channel,
              accountId,
              args: params,
              action,
              dryRun,
              sendBufferHandoff: preserveSendBuffer
                ? route.gatewaySelectsAccount && !accountId
                  ? "defer-account"
                  : "check-account"
                : undefined,
              assertClientUploadAllowed:
                route.assertTargetAuthorityCurrent ?? input.assertDirectAdapterHandoff,
              threadUpload:
                action === "send" &&
                typeof params.to === "string" &&
                typeof params.threadId === "string"
                  ? {
                      prepare: channelPlugin.threading?.prepareThreadUpload,
                      to: params.to,
                      threadId: params.threadId,
                      signal: input.abortSignal,
                    }
                  : undefined,
              mediaPolicy,
              extraParamKeys: extraActionMediaSourceParamKeys,
            });

          const stagesBuffer = action === "send" || action === "thread-reply";
          if (!stagesBuffer) {
            await hydrateActionAttachmentParams();
          }

          const resolvedTarget =
            route.preparedThreadTarget ??
            (await resolveMessageTarget({
              threadRecipient: route.threadRecipient,
              cfg,
              channel,
              action,
              args: params,
              accountId,
              toolContext: input.toolContext,
              agentId: resolvedAgentId,
              deferExternalTargetResolution: defersExternalTargetResolution,
              telegramPostingRestrictions: route.telegramPostingRestrictions,
              plugin: channelPlugin,
            }));

          if (route.threadRecipient?.inherit) {
            input.preparedThreadTarget = resolvedTarget;
          }

          if (stagesBuffer) {
            runInThread = await hydrateActionAttachmentParams();
          }

          return {
            cfg,
            params,
            idempotencyKey: normalizeOptionalString(params.idempotencyKey),
            channel,
            channelPlugin,
            mediaAccess,
            accountId,
            dryRun,
            gateway,
            input: route.assertTargetAuthorityCurrent
              ? { ...input, assertDirectAdapterHandoff: route.assertTargetAuthorityCurrent }
              : input,
            agentId: resolvedAgentId,
            resolvedTarget,
            preparedThread:
              channelPlugin.threading?.deliveryThreadIds?.[action] &&
              (resolvedTarget || !route.threadRecipient?.selectAfterLookup) &&
              typeof params.to === "string" &&
              typeof params.threadId === "string"
                ? {
                    to: resolvedTarget?.to ?? params.to,
                    threadId: params.threadId,
                    scopedThreadId: route.scopedThreadId,
                  }
                : undefined,
            abortSignal: input.abortSignal,
          };
        },
        input.abortSignal,
      );
      if (!context.dryRun && !isFencedProviderReadAction(action)) {
        await beforeMessageDeliveryAttempt(context.input);
        if (
          context.input.messageActionAuthorization?.scheduled ||
          context.input.messageActionAuthorization?.deliveryAttempt
        ) {
          const deliveryInput = context.input;
          context.input = {
            ...deliveryInput,
            assertDirectAdapterHandoff: captureMessageDeliveryAuthority(deliveryInput),
          };
        }
      }
      if (action === "send") {
        const deliver = () => executeMessageSend(context, route.gatewaySelectsAccount);
        return runInThread ? runInThread(deliver) : deliver();
      }
      if (action === "poll") {
        return executeMessagePoll(context);
      }
      if (route.threadDirectoryGateway) {
        throwIfAborted(context.abortSignal);
        const { listKnownThreads } = await import("./message-thread-directory.js");
        return listKnownThreads({ ...context, gateway: route.threadDirectoryGateway });
      }
      if (context.dryRun && (action === "reply" || action === "thread-reply")) {
        // A native reply without a projected recipient has no earlier selection.
        // Use the same address and quote as live dispatch, including plugin aliases.
        const nativeTarget = resolveNativeActionTarget(action, params, {
          channel: context.channel,
          aliasSpec: context.channelPlugin.actions?.messageActionTargetAliases?.[action],
        });
        const to =
          nativeTarget ??
          readToolStringParam(params, "to") ??
          readToolStringParam(params, "channelId");
        if (to) {
          resolveActionDeliveryThread(context, to, Boolean(readToolStringParam(params, "replyTo")));
          context.input.preparedThreadTarget ??= context.resolvedTarget;
        }
      }
      return executeMessagePlugin(context);
    },
    input.abortSignal,
  );
  if (
    result.dryRun &&
    input.cliThreadAction === "thread-reply" &&
    (result.kind === "send" || result.kind === "action")
  ) {
    // Routing may replace or suppress the requested thread. Read the checked
    // destination and keep quoted messages out of the thread address.
    const target =
      result.to ?? readToolStringParam(params, "channelId") ?? readToolStringParam(params, "to");
    if (target) {
      const threadId = readToolStringParam(params, "threadId");
      const rootMessageId = result.kind === "action" ? input.cliThreadRootMessageId : undefined;
      result.threadPreview = {
        target,
        ...(threadId ? { threadId } : {}),
        ...(rootMessageId ? { rootMessageId } : {}),
      };
    }
  }
  return result;
}
