import { basenameFromAnyPath } from "@openclaw/media-core/file-name";
import { escapeChatMarkdownText } from "@openclaw/normalization-core/markdown-escape";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  normalizeOptionalStringifiedId,
} from "@openclaw/normalization-core/string-coerce";
import { resolveModelResponsePrefixContext } from "../../auto-reply/reply/response-prefix-template.js";
import { findChatChannelLabel } from "../../channels/ids.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { isScheduledMessageWriteAction } from "../../channels/plugins/message-action-dispatch.js";
import type { ChannelMessageActionName } from "../../channels/plugins/types.public.js";
import { resolveCommandSecretRefsViaGateway } from "../../cli/command-secret-gateway.js";
import { getScopedChannelsCommandSecretTargets } from "../../cli/command-secret-targets.js";
import { resolveMessageSecretScope } from "../../cli/message-secret-scope.js";
import { getRuntimeConfig, getRuntimeConfigSnapshot } from "../../config/config.js";
import { resolveCurrentConversationByDelivery } from "../../config/sessions/conversation-registry.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { inheritTelegramPostingLimits } from "../../config/sessions/session-entry-lineage.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import {
  composePreparedOnlySessionSource,
  composeSessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { resolveMirroredTranscriptText } from "../../config/sessions/transcript-mirror.js";
import * as transcriptWrite from "../../config/sessions/transcript-write-context.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import * as turnCapability from "../../gateway/message-action-turn-capability.js";
import {
  resolveMessageBroadcastAccountPlan,
  validateExplicitMessageAccountSelection,
} from "../../infra/outbound/message-account-selection.js";
import type { MessageActionResult } from "../../infra/outbound/message-action-contracts.js";
import { projectGatewayQueuedDeliveryResult } from "../../infra/outbound/message-action-execution.js";
import { hasAcceptedMessageActionResult } from "../../infra/outbound/message-action-result-acceptance.js";
import { getToolResult, runMessageAction } from "../../infra/outbound/message-action-runner.js";
import { SEND_BUFFER_MEDIA_URL } from "../../infra/outbound/message.js";
import { enforceMessageActionAllowlist } from "../../infra/outbound/outbound-policy.js";
import { resolveOutboundMediaUrls } from "../../infra/outbound/reply-payload-parts.js";
import * as mirror from "../../infra/outbound/source-reply-mirror.js";
import { logWarn } from "../../logger.js";
import { sentMediaDigestScope, sentMediaDigestsKey } from "../../media/sent-media-digests.js";
import { extractOriginalFilename } from "../../media/store.js";
import { readBooleanParam } from "../../plugin-sdk/boolean-param.js";
import { stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import { getPreparedMessageToolCatalog } from "../../plugins/prepared-message-tool-catalog.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import { normalizeConversationPeerId } from "../../routing/conversation-ref.js";
import { isCronSessionKey, parseAgentSessionKey } from "../../routing/session-key.js";
import { withChannelReadAuthority } from "../../shared/channel-read-authority.js";
import * as sessionRoute from "../../utils/delivery-context.read.js";
import { normalizeMessageChannel } from "../../utils/message-channel.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { bindAgentToolAvailability } from "../agent-tool-availability.js";
import { runWithAgentToolSourceExecutionScope } from "../agent-tool-source-execution-guard.js";
import * as embeddedMessageDelivery from "../embedded-agent-message-delivery.js";
import { isMessageToolConversationCreateActionName } from "../embedded-agent-messaging.js";
import { collectMessagingMediaUrlsFromRecord } from "../embedded-agent-tool-media.js";
import { createSandboxBridgeReadFile } from "../sandbox-media-paths.js";
import { writePrivateTempFile } from "../sessions/tools/private-temp-file.js";
import { isToolResultError, readToolResultDetails } from "../tool-result-error.js";
import { captureAgentWorkspaceReadiness } from "../workspace-readiness.js";
import { type AnyAgentTool, jsonResult, readToolStringParam } from "./common.js";
import { getGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import {
  createMessageToolDecisionRecorder,
  resolveTrustedDecisionChannel,
} from "./message-tool-decision.js";
import {
  buildMessageToolDescription,
  type MessageToolDiscoveryParams,
  resolveAgentAccountId,
  resolveEffectiveCurrentChannelContext,
  resolveEffectiveCurrentChannelContextForRequest,
  resolveMessageToolDiscovery,
  resolveMessageToolDiscoveryAsync,
  resolveMessageToolDefinitionContext,
  prepareMessageToolSessionBinding,
  readMessageToolSessionEntry,
  resolveMessageToolScheduledAccountScope,
  supportsMessageToolPromptReactions,
} from "./message-tool-discovery.js";
import type { MessageToolOptions } from "./message-tool-execution.types.js";
import { createMessageToolExplicitTargetGuard } from "./message-tool-explicit-target.js";
import { createMessageToolGateway } from "./message-tool-gateway.js";
import { prepareMessageToolGroupThread } from "./message-tool-group-thread.js";
import {
  buildMessageToolDeliveryFingerprint,
  normalizeMessageToolIdempotencyKeyPart,
} from "./message-tool-idempotency.js";
import {
  prepareMessageActionAccount,
  projectScheduledMessageActionPartialResult,
  shouldRevalidateCompletedMessageAction,
} from "./message-tool-scheduled-execution.js";
import { MessageToolSchema } from "./message-tool-schema.js";
import { resolveExecutingMessageSendFinal } from "./message-tool-send-final.js";
import { prepareMessageSendRun, startMessageSendRun } from "./message-tool-send-run.js";
import {
  enforceSourceReplyOnlyMessageAction,
  enforceSourceReplyOnlyTextDirectives,
  enforceTrustedTurnExplicitAccount,
  resolveSourceReplySinkDeliveryMode,
} from "./message-tool-source-policy.js";
import { buildMessageToolThreadingContext } from "./message-tool-threading-context.js";
import { createMessageToolTurnAuthority } from "./message-tool-turn-authority.js";
import {
  hasSanitizedSendPayloadContent,
  sanitizeMessageToolVisiblePayload,
  type VisibleTextSuppressionReason,
} from "./message-tool-visible-content.js";
import {
  recordPollVote,
  resolvePollVoteEchoRoute,
  suppressPollVoteEcho,
} from "./poll-vote-echo.js";

type MessageSend = Extract<MessageActionResult, { kind: "send" }>;

function fileName(url: string) {
  return extractOriginalFilename(resolveMirroredTranscriptText({ mediaUrls: [url] }) ?? "");
}

type Store = { agentId: string; storePath: string };
async function sentMessageRecipient(scope: Store, send: MessageSend) {
  const { channel, to: target } = send;
  const accountId = normalizeAccountId(send.accountId);
  const address = { channel, accountId, target, threadId: send.sessionRoute?.threadId };
  const match = await resolveCurrentConversationByDelivery(scope, address);
  const chat = match.ambiguous ? undefined : match.conversation;
  if (!chat?.sessionKey) {
    return undefined;
  }
  const entry = await readSessionEntryReadOnlyInWorker({ ...scope, sessionKey: chat.sessionKey });
  const origin = sessionRoute.sessionDeliveryOrigin(entry);
  const paired =
    origin?.chatType === "direct" &&
    origin.provider === channel &&
    normalizeAccountId(origin.accountId) === accountId &&
    origin.to === chat.target;
  const label =
    chat.kind === "direct" ? paired && origin.label : (entry?.groupChannel ?? entry?.subject);
  const name =
    label &&
    normalizeOptionalString(
      label.replace(/(?: \(@\w+\))?(?:^| )(?:(?:user|channel) )?id:\S+(?: topic:\d+)?$/, ""),
    );
  if (
    !name ||
    /[@:]|^\+?[\d ()-]+$|^[a-f\d]{32,}$/i.test(name.replace(/\]\(https?:\/\//gi, "]("))
  ) {
    return undefined;
  }
  const peer = (id: string) => normalizeConversationPeerId(channel, id).toLowerCase();
  const ids = [target, chat.peerId, chat.nativeDirectUserId, chat.nativeChannelId, entry?.groupId];
  return ids.some((id) => id && peer(id) === peer(name)) ? undefined : name;
}

export function createMessageTool(options?: MessageToolOptions): AnyAgentTool {
  const steps = createMessageToolSteps(options, readMessageToolSessionEntry(options));
  let next = steps.next();
  while (!next.done) {
    next = steps.next(resolveMessageToolDiscovery(next.value));
  }
  return next.value;
}

export async function createMessageToolAsync(options?: MessageToolOptions): Promise<AnyAgentTool> {
  const steps = createMessageToolSteps(options, await prepareMessageToolSessionBinding(options));
  let next = steps.next();
  while (!next.done) {
    next = steps.next(await resolveMessageToolDiscoveryAsync(next.value));
  }
  return next.value;
}

function* createMessageToolSteps(
  options?: MessageToolOptions,
  sessionEntry?: SessionEntry,
): Generator<
  MessageToolDiscoveryParams,
  AnyAgentTool,
  Awaited<ReturnType<typeof resolveMessageToolDiscoveryAsync>>
> {
  const workspaceReadiness = captureAgentWorkspaceReadiness(
    options?.runSessionKey ?? options?.agentSessionKey,
  );
  let generatedIdempotencyCounter = 0;
  const rawPollEchoSessionKey = options?.agentSessionKey?.trim() || undefined;
  const failedAutogeneratedIdempotencyKeys = new Map<string, string>();
  const inferredCurrentChannel = resolveEffectiveCurrentChannelContext(options);
  const definitionContext = resolveMessageToolDefinitionContext(options, sessionEntry);
  const postingLimits = inheritTelegramPostingLimits(sessionEntry, options?.scheduledToolTargets);
  const supportsPromptReactions = supportsMessageToolPromptReactions(options, sessionEntry);
  const preparedMessageToolCatalog =
    options?.preparedMessageToolCatalog ?? getPreparedMessageToolCatalog();
  const currentThreadTs =
    options?.currentThreadTs ??
    (options?.agentThreadId != null
      ? stringifyRouteThreadId(options.agentThreadId)
      : inferredCurrentChannel.currentThreadTs);
  const replyToMode = options?.replyToMode ?? (currentThreadTs ? "all" : undefined);
  const agentAccountId =
    resolveAgentAccountId(options?.agentAccountId) ?? inferredCurrentChannel.accountId;
  const sourceReplySinkDeliveryMode = resolveSourceReplySinkDeliveryMode(
    inferredCurrentChannel.currentChannelProvider,
    options?.sourceReplyDeliveryMode,
  );
  const sourceReplyTranscriptOnly =
    options?.inputProvenance?.kind === "inter_session" &&
    sessionRoute.sessionDeliveryChannel(sessionEntry) !== undefined;
  const resolvedAgentId =
    options?.agentId ??
    (options?.agentSessionKey
      ? resolveSessionAgentId({ sessionKey: options.agentSessionKey, config: options.config })
      : undefined);
  const pollEchoSessionKey =
    rawPollEchoSessionKey && resolvedAgentId && sourceReplySinkDeliveryMode === "message_tool_only"
      ? `${resolvedAgentId}\0${rawPollEchoSessionKey}`
      : undefined;
  const turnAuthority = createMessageToolTurnAuthority({
    token: options?.messageActionTurnCapability,
    agentId: resolvedAgentId,
    runId: options?.runId,
    sessionKey: options?.agentSessionKey,
    sessionId: options?.sessionId,
    getConfig: () => options?.config ?? getRuntimeConfig(),
    admitScheduledInvocation: options?.admitScheduledInvocation,
  });
  const discoveryConfig = options?.config ?? getRuntimeConfigSnapshot();
  const messageToolDiscoveryParams: MessageToolDiscoveryParams | undefined = discoveryConfig
    ? {
        cfg: discoveryConfig,
        currentChatType: definitionContext.currentChatType,
        currentChannelProvider: definitionContext.currentChannelProvider,
        currentChannelId: definitionContext.currentChannelId,
        currentThreadTs: definitionContext.currentThreadTs,
        supportsPromptReactions,
        currentAccountId:
          definitionContext.accountId ??
          (options?.agentSessionKey ? undefined : options?.agentAccountId),
        isScheduledRun: isCronSessionKey(options?.agentSessionKey),
        scheduledAccountScope: resolveMessageToolScheduledAccountScope(
          options?.scheduledToolPolicy,
          sessionEntry,
          turnAuthority.scheduledDiscordRead,
        ),
        sessionKey: options?.agentSessionKey,
        sessionId: options?.sessionId,
        agentId: resolvedAgentId,
        preparedMessageToolCatalog,
      }
    : undefined;
  const decisionChannel = resolveTrustedDecisionChannel(
    inferredCurrentChannel.currentChannelProvider,
    preparedMessageToolCatalog,
  );
  const explicitTargetGuard = options?.requireExplicitTarget
    ? createMessageToolExplicitTargetGuard({
        currentChannelProvider: inferredCurrentChannel.currentChannelProvider,
        preparedMessageToolCatalog,
        decisionChannel,
      })
    : undefined;
  const discovered = messageToolDiscoveryParams ? yield messageToolDiscoveryParams : undefined;
  options?.onAvailability?.(discovered?.available ?? true);
  const actions = discovered?.actions;
  const baseSchema = discovered?.schema ?? MessageToolSchema;
  const description =
    buildMessageToolDescription(actions) +
    (supportsPromptReactions && (!actions || actions.includes("react"))
      ? " When the current WebChat prompt permits reactions, react with emoji (and optional remove:true) as the agent. Omit channel, target, and messageId. This stays local; use an explicit external channel and messageId for external reactions."
      : "");
  const sandboxRoot = options?.sandboxRoot?.trim();
  const sandboxWorkspaceMediaAccess =
    sandboxRoot && options?.sandboxFsBridge && options.sandboxWorkspaceMediaReadAllowed === true
      ? {
          localRoots: [
            sandboxRoot,
            ...(options?.sandboxContainerWorkdir ? [options.sandboxContainerWorkdir] : []),
            ...(options?.sandboxReadOnlyResourceMounts?.map((mount) => mount.containerPath) ?? []),
          ],
          readFile: createSandboxBridgeReadFile({
            sandbox: { root: sandboxRoot, bridge: options.sandboxFsBridge },
          }),
          workspaceDir: sandboxRoot,
        }
      : undefined;

  let sessionsSendCallable = false;
  const tool: AnyAgentTool = {
    label: "Message",
    name: "message",
    displaySummary: "Send and manage messages across configured channels.",
    description,
    parameters: baseSchema,
    prepareBeforeToolCallParams: explicitTargetGuard?.prepareBeforeToolCallParams,
    finalizeBeforeToolCallParams: explicitTargetGuard?.finalizeBeforeToolCallParams,
    execute: async (toolCallId, args, signal) => {
      const assertCaller = turnAuthority.captureCaller(signal, () =>
        composePreparedOnlySessionSource(getGatewayToolCallerIdentity()),
      );
      const params = { ...(args as Record<string, unknown>) };
      const action = readToolStringParam(params, "action", {
        required: true,
      }) as ChannelMessageActionName;
      const fileOutput = params.output === "file";
      if (
        params.output !== undefined &&
        (!fileOutput || (action !== "read" && action !== "channel-list"))
      ) {
        throw new Error('output must be "file" and is supported only for read and channel-list.');
      }
      const outputOwner =
        resolvedAgentId && options?.sessionId
          ? { agentId: resolvedAgentId, sessionId: options.sessionId }
          : undefined;
      if (fileOutput && !outputOwner) {
        throw new Error("File output requires an owning agent session.");
      }
      delete params.output;
      const runRequested = readBooleanParam(params, "run") === true;
      delete params.run;
      if (runRequested && action !== "send") {
        throw new Error('run=true is supported only for action="send".');
      }
      const {
        authorization: trustedTurnContext,
        currentPromptReaction,
        sourceReplyOperation,
        sourceReplyProgress,
        config: rawConfig,
        scheduledRead,
        assertDashboardReadCurrent,
        hasChannelTurnContext,
        gatewayTurnCapability,
      } = turnAuthority.beginInvocation(action);
      const messageActionAuthorization: turnCapability.MessageActionAuthorization =
        trustedTurnContext ?? {};
      const requestedAccountId = readToolStringParam(params, "accountId");
      const effectiveCurrentChannel = await resolveEffectiveCurrentChannelContextForRequest(
        options,
        {
          config: rawConfig,
          action,
          params,
          accountId: requestedAccountId ?? agentAccountId,
          preparedMessageToolCatalog,
        },
      );
      const decisions = createMessageToolDecisionRecorder({
        actionId: toolCallId,
        action,
        channel: decisionChannel,
      });
      const executionIdentityToken =
        !options?.runId || decisions.executionIdentityToken?.runId === options.runId
          ? decisions.executionIdentityToken
          : undefined;
      const deliveryRunId = options?.runId ?? executionIdentityToken?.runId;
      const scopedGrant =
        scheduledRead ??
        (isScheduledMessageWriteAction(action) ? messageActionAuthorization.scheduled : undefined);
      if (normalizeOptionalString(options?.messageActionTurnCapability) && !trustedTurnContext) {
        decisions.recordTurnCapabilityInactive();
        throw new Error("message action turn capability is no longer active");
      }
      const scheduled = messageActionAuthorization.scheduled;
      const assertActionCurrent = composeSessionSourceAssertion(
        [assertCaller, scopedGrant?.assertSourceCurrent ?? scheduled?.assertCurrent],
        (assertSources) => {
          turnAuthority.assertCurrent();
          assertSources();
          assertDashboardReadCurrent?.();
        },
      );
      assertActionCurrent();
      if (options?.sourceReplyOnly) {
        decisions.runBoundary(() =>
          enforceSourceReplyOnlyMessageAction({
            action,
            args: params,
            currentChannelProvider: effectiveCurrentChannel.currentChannelProvider,
            currentChannelId: effectiveCurrentChannel.currentChannelId,
            currentMessagingTarget: effectiveCurrentChannel.currentMessagingTarget,
            currentThreadTs,
            currentMessageId: options.currentMessageId,
            currentAccountId: agentAccountId,
            trustedTurnContext,
          }),
        );
      }
      const requestedSourceReplyFinal =
        typeof params.final === "boolean" ? params.final : undefined;
      const sourceReplyFinal =
        action === "send"
          ? resolveExecutingMessageSendFinal(params, options?.messageToolFinalByDefault)
          : requestedSourceReplyFinal;
      delete params.final;

      const suppressedVisiblePayloadReason = sanitizeMessageToolVisiblePayload(
        params,
        options?.agentSessionKey,
      );
      if (options?.sourceReplyOnly) {
        decisions.runBoundary(() => enforceSourceReplyOnlyTextDirectives(params));
      }

      if (
        suppressedVisiblePayloadReason &&
        action === "send" &&
        !hasSanitizedSendPayloadContent(params)
      ) {
        decisions.recordVisibleTextSuppressed(suppressedVisiblePayloadReason);
        return jsonResult({
          status: "suppressed",
          reason: suppressedVisiblePayloadReason,
          message:
            suppressedVisiblePayloadReason === "inbound_metadata_echo"
              ? "Suppressed outbound message text because it matched inbound runtime metadata."
              : "Suppressed outbound message text because it matched internal runtime context.",
        });
      }
      if (explicitTargetGuard) {
        decisions.runBoundary(() => explicitTargetGuard.require(params, action));
      }
      const requestedChannel = normalizeOptionalLowercaseString(params.channel);
      const reactionChannel =
        requestedChannel ??
        (currentPromptReaction ||
        parseAgentSessionKey(options?.agentSessionKey)?.rest.startsWith("dashboard:")
          ? "webchat"
          : normalizeMessageChannel(options?.currentChannelProvider)) ??
        "webchat";
      const reactsToCurrentPrompt = action === "react" && reactionChannel === "webchat";
      if (reactsToCurrentPrompt && !currentPromptReaction) {
        throw new Error("No prompt here permits reactions; pass channel, target, and messageId.");
      }
      if (reactsToCurrentPrompt && currentPromptReaction) {
        const allowedParams = new Set(["action", "channel", "emoji", "remove", "dryRun"]);
        if (
          Object.keys(params).some((key) => params[key] !== undefined && !allowedParams.has(key))
        ) {
          throw new Error(
            "WebChat reactions only target the current prompt; omit target, messageId, and identity parameters.",
          );
        }
        decisions.runBoundary(() =>
          enforceMessageActionAllowlist({
            cfg: rawConfig,
            agentId: resolvedAgentId,
            action,
          }),
        );
        const emoji = readToolStringParam(params, "emoji", { required: true });
        const remove = readBooleanParam(params, "remove") === true;
        const dryRun = readBooleanParam(params, "dryRun") === true;
        const result = await runWithAgentToolSourceExecutionScope(assertActionCurrent, () =>
          currentPromptReaction({
            emoji,
            remove,
            dryRun,
            assertCurrent: assertActionCurrent,
          }),
        );
        assertActionCurrent();
        const sourceReplyDelivered =
          requestedSourceReplyFinal === true && result.changed && !remove && !dryRun;
        if (sourceReplyDelivered) {
          sourceReplyOperation?.markSourceReplyDelivered();
        }
        return embeddedMessageDelivery.attachEmbeddedMessageDeliveryFact(
          jsonResult({ ok: true, channel: "webchat", ...result, remove, dryRun }),
          {
            status: dryRun ? "dryRun" : "settled",
            partialDelivery: false,
            createdThreadIds: [],
            ...(sourceReplyDelivered ? { sourceReplyDelivered: true } : {}),
          },
        );
      }

      const gatewayContext = { ...options, messageActionTurnCapability: gatewayTurnCapability };
      const invocation = {
        resolveConfig: () => cfg,
        preserveWriteOutcome: Boolean(
          messageActionAuthorization.scheduled &&
          !scheduledRead &&
          readBooleanParam(params, "dryRun") !== true,
        ),
        hasScheduledAuthority: Boolean(messageActionAuthorization.scheduled),
      };
      const posted: MessageSend["deliveredPayloads"] = [];
      const gateway = transcriptWrite.sentPayloadScope.run(posted, () =>
        createMessageToolGateway(params, gatewayContext, signal, invocation),
      );
      await decisions.runBoundaryAsync(() =>
        validateExplicitMessageAccountSelection({
          cfg: rawConfig,
          accountId: requestedAccountId,
          checkResolvedAccount: false,
        }),
      );
      const scheduledAccountId = await prepareMessageActionAccount({
        grant: scopedGrant,
        cfg: rawConfig,
        params,
        action,
        requestedChannel,
        requestedAccountId,
        hasChannelTurnContext,
        sessionKey: options?.runSessionKey,
        toolContext: effectiveCurrentChannel,
        agentId: resolvedAgentId,
      });
      const scope = resolveMessageSecretScope({
        channel: params.channel,
        target: params.target,
        targets: params.targets,
        fallbackChannel: effectiveCurrentChannel.currentChannelProvider,
        accountId: requestedAccountId,
        fallbackAccountId: scheduledAccountId ?? agentAccountId,
      });
      const unscopedExplicitBroadcast =
        action === "broadcast" &&
        (!requestedChannel || requestedChannel === "all") &&
        requestedAccountId !== undefined;
      const explicitAccountId = await decisions.runBoundaryAsync(() =>
        validateExplicitMessageAccountSelection({
          cfg: rawConfig,
          channel: unscopedExplicitBroadcast ? undefined : scope.channel,
          accountId: requestedAccountId ?? scheduledAccountId,
          checkResolvedAccount: false,
        }),
      );
      const broadcastAccountPlan =
        unscopedExplicitBroadcast && explicitAccountId
          ? await resolveMessageBroadcastAccountPlan({
              cfg: rawConfig,
              accountId: explicitAccountId,
            })
          : undefined;
      decisions.runBoundary(() =>
        enforceTrustedTurnExplicitAccount({
          explicitAccountId,
          selectedChannels: broadcastAccountPlan
            ? broadcastAccountPlan.candidateChannels
            : [scope.channel],
          trustedCurrentChannel: trustedTurnContext?.toolContext?.currentChannelProvider,
          trustedRequesterAccountId: trustedTurnContext?.requesterAccountId,
          hasTrustedTurnContext: hasChannelTurnContext,
        }),
      );
      if (explicitAccountId) {
        scope.accountId = explicitAccountId;
        params.accountId = explicitAccountId;
      }
      const scopedTargets = getScopedChannelsCommandSecretTargets({
        config: rawConfig,
        channel: broadcastAccountPlan ? undefined : scope.channel,
        ...(broadcastAccountPlan ? { channels: broadcastAccountPlan.secretChannels } : {}),
        accountId: scope.accountId,
      });
      const cfg = (
        await resolveCommandSecretRefsViaGateway({
          config: rawConfig,
          commandName: "tools.message",
          targetIds: scopedTargets.targetIds,
          ...(scopedTargets.allowedPaths ? { allowedPaths: scopedTargets.allowedPaths } : {}),
          mode: "enforce_resolved",
        })
      ).resolvedConfig;
      assertActionCurrent();

      const accountId = explicitAccountId ?? scheduledAccountId ?? agentAccountId;
      const sendRun = runRequested
        ? await decisions.runBoundaryAsync(async () =>
            prepareMessageSendRun({
              args: params,
              cfg,
              channel: scope.channel,
              agentId: resolvedAgentId,
              ownSessionKeys: [options?.agentSessionKey, options?.runSessionKey],
              sessionsSend: sessionsSendCallable ? options?.sessionsSend : undefined,
            }),
          )
        : undefined;
      assertActionCurrent();
      const pollVoteEchoRoute = resolvePollVoteEchoRoute({
        action,
        args: params,
        channel: scope.channel ?? effectiveCurrentChannel.currentChannelProvider,
        accountId,
        currentChannelId: effectiveCurrentChannel.currentChannelId,
        currentMessagingTarget: effectiveCurrentChannel.currentMessagingTarget,
        preparedMessageToolCatalog,
      });
      if (suppressPollVoteEcho(pollEchoSessionKey, pollVoteEchoRoute, action, params)) {
        decisions.recordPollVoteEchoSuppressed();
        return jsonResult({
          status: "suppressed",
          reason: "poll_vote_echo" satisfies VisibleTextSuppressionReason,
          message: "Suppressed outbound text because it only restated the poll vote just cast.",
        });
      }

      const toolContext = buildMessageToolThreadingContext(
        effectiveCurrentChannel,
        { currentThreadTs, replyToMode },
        options,
      );
      const sourceToolContext = toolContext && {
        ...toolContext,
        sameChannelThreadRequired: trustedTurnContext?.toolContext?.sameChannelThreadRequired,
      };
      const groupThread = prepareMessageToolGroupThread(params, {
        action,
        channel: scope.channel,
        accountId,
        currentAccountId: agentAccountId,
        toolContext: sourceToolContext,
        catalog: preparedMessageToolCatalog,
      });
      let autogeneratedDeliveryFingerprint: string | undefined;
      let actionIdempotencyKey = normalizeOptionalString(params.idempotencyKey);
      if (!actionIdempotencyKey && options?.runId) {
        autogeneratedDeliveryFingerprint = buildMessageToolDeliveryFingerprint({ action, params });
        actionIdempotencyKey = failedAutogeneratedIdempotencyKeys.get(
          autogeneratedDeliveryFingerprint,
        );
        if (!actionIdempotencyKey) {
          const operationId =
            normalizeMessageToolIdempotencyKeyPart(toolCallId) ??
            String(++generatedIdempotencyCounter);
          const runId = normalizeMessageToolIdempotencyKeyPart(options.runId) ?? options.runId;
          actionIdempotencyKey = `${runId}:message-tool:${autogeneratedDeliveryFingerprint}:${operationId}`;
        }
      }
      const actionParams = actionIdempotencyKey
        ? { ...params, idempotencyKey: actionIdempotencyKey }
        : params;
      const hasExactSourceTurn =
        action === "send" &&
        normalizeOptionalString(trustedTurnContext?.toolContext?.currentSourceTurnId) !== undefined;
      return await withChannelReadAuthority(
        action === "download-file" || scheduledRead || assertDashboardReadCurrent
          ? assertActionCurrent
          : undefined,
        async () => {
          let result: MessageActionResult;
          const digests = new Map<string, string>();
          const runAction = (input: Parameters<typeof runMessageAction>[0]) =>
            transcriptWrite.sentPayloadScope.run(posted, runMessageAction, input);
          try {
            result = await runWithAgentToolSourceExecutionScope(assertActionCurrent, () =>
              groupThread.run(() =>
                sentMediaDigestScope.run(digests, runAction, {
                  cfg,
                  action,
                  params: actionParams,
                  actionOrigin: "message-tool",
                  // Core delivery reports the posted text that the destination turn receives.
                  ...(sendRun
                    ? { forceCoreDelivery: true, checkSessionRoute: sendRun.checkRoute }
                    : {}),
                  responsePrefixContext:
                    options?.modelProvider && options.modelId
                      ? resolveModelResponsePrefixContext({
                          provider: options.modelProvider,
                          model: options.modelId,
                          thinkLevel: options.requesterThinkingLevel,
                        })
                      : undefined,
                  defaultAccountId: accountId ?? undefined,
                  telegramPostingRestrictions: postingLimits,
                  ...turnCapability.selectMessageActionRequesterIdentity(trustedTurnContext),
                  messageActionAuthorization,
                  assertDirectAdapterHandoff: assertActionCurrent,
                  onPlatformSendDispatch: messageActionAuthorization.scheduled
                    ? async () => assertActionCurrent()
                    : undefined,
                  skipQueue: Boolean(messageActionAuthorization.scheduled),
                  senderIsOwner: options?.senderIsOwner,
                  conversationReadOrigin: options?.conversationReadOrigin,
                  workspaceDir: options?.workspaceDir,
                  workspaceReadiness,
                  broadcastAccountPlan,
                  gateway,
                  toolContext,
                  sessionKey: options?.agentSessionKey,
                  sourceReplySessionKey: options?.runSessionKey,
                  sessionId: options?.sessionId,
                  runId: deliveryRunId,
                  executionIdentityToken,
                  agentId: resolvedAgentId,
                  workspaceMediaAccess: sandboxWorkspaceMediaAccess,
                  requesterOrigin: getGatewayToolCallerIdentity()?.requesterOrigin,
                  sandboxRoot: options?.sandboxRoot,
                  sandboxContainerWorkdir: options?.sandboxContainerWorkdir,
                  sourceReplyDeliveryMode: sourceReplySinkDeliveryMode,
                  sourceReplyTranscriptOnly,
                  sourceReplyFinal: hasExactSourceTurn
                    ? sourceReplyFinal
                    : action === "send" && sourceReplyFinal === false
                      ? false
                      : undefined,
                  sourceReplyToolCallId: hasExactSourceTurn ? toolCallId : undefined,
                  onActionDenied: (error, channel, receiptDiscriminator) =>
                    decisions.recordTypedDenial(
                      error,
                      resolveTrustedDecisionChannel(channel, preparedMessageToolCatalog),
                      receiptDiscriminator,
                    ),
                  inboundEventKind: options?.inboundEventKind,
                  inboundAudio: options?.hasCurrentInboundAudio?.() ?? options?.currentInboundAudio,
                  abortSignal: signal,
                }),
              ),
            );
          } catch (error) {
            const partialResult = projectScheduledMessageActionPartialResult({
              error,
              action,
              actionParams: params,
              scopeChannel: scope.channel,
              hasScheduledAuthority: Boolean(messageActionAuthorization.scheduled),
            });
            if (partialResult) {
              result = partialResult;
            } else {
              if (autogeneratedDeliveryFingerprint && actionIdempotencyKey) {
                failedAutogeneratedIdempotencyKeys.set(
                  autogeneratedDeliveryFingerprint,
                  actionIdempotencyKey,
                );
              }
              const queuedDelivery = projectGatewayQueuedDeliveryResult(error);
              if (queuedDelivery) {
                return jsonResult(queuedDelivery);
              }
              decisions.recordTypedDenial(error);
              throw error;
            }
          }
          if (
            autogeneratedDeliveryFingerprint &&
            failedAutogeneratedIdempotencyKeys.get(autogeneratedDeliveryFingerprint) ===
              actionIdempotencyKey
          ) {
            failedAutogeneratedIdempotencyKeys.delete(autogeneratedDeliveryFingerprint);
          }
          decisions.recordActionResult(
            result,
            resolveTrustedDecisionChannel(result.channel, preparedMessageToolCatalog),
          );
          const toolResult = getToolResult(result);
          const sourceReply = {
            action,
            cfg,
            channel: result.channel,
            actionParams: "to" in result ? { ...actionParams, target: result.to } : actionParams,
            accountId,
            currentAccountId: agentAccountId,
            sessionKey: options?.agentSessionKey,
            toolContext: sourceToolContext,
            deliveredPayload: result.payload,
            sourceReplyFinal,
            replyToIsExplicit: Boolean(readToolStringParam(actionParams, "replyTo")),
          };
          const currentSourceReply =
            result.handledBy === "internal-source"
              ? !sourceReplyTranscriptOnly
              : await mirror.isDeliveredCurrentSourceReplyAsync(sourceReply);
          if (
            !embeddedMessageDelivery.hasAcceptedBroadcastDelivery(result) &&
            shouldRevalidateCompletedMessageAction({
              hasScheduledAuthority: Boolean(messageActionAuthorization.scheduled),
              scheduledRead: Boolean(scheduledRead),
              dryRun: result.dryRun,
              acceptedResult: hasAcceptedMessageActionResult(
                result,
                messageActionAuthorization.scheduled !== undefined,
              ),
            })
          ) {
            assertActionCurrent();
          }
          const deliveryFact = embeddedMessageDelivery.projectEmbeddedMessageDeliveryFact(
            result,
            currentSourceReply,
          );
          const sessionKey = options?.runSessionKey ?? options?.agentSessionKey;
          if (
            result.kind === "send" &&
            outputOwner &&
            sessionKey &&
            !currentSourceReply &&
            !result.dryRun &&
            result.handledBy !== "internal-source" &&
            !mirror.shouldMirrorDeliveredSourceReplyToTranscript(sourceReply)
          ) {
            const fact =
              deliveryFact ??
              embeddedMessageDelivery.projectPluginMessageDeliveryFact(result.payload);
            if (fact?.status === "settled" && !fact.partialDelivery) {
              const { agentId, sessionId } = outputOwner;
              const store = {
                agentId,
                storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId }),
              };
              const recipient = await sentMessageRecipient(store, result).catch(() => undefined);
              const payloads = posted.length ? posted : (result.deliveredPayloads ?? []);
              const sent = asOptionalRecord(result.payload);
              const receipt = asOptionalRecord(
                sent?.batchReceipt ?? asOptionalRecord(sent?.result)?.receipt ?? sent?.receipt,
              );
              const parts = Array.isArray(receipt?.parts) ? receipt.parts : [];
              const confirmed = parts.map((part) => asOptionalRecord(part));
              const media = payloads.flatMap((payload) => {
                const urls = resolveOutboundMediaUrls(payload);
                const channelData = asOptionalRecord(
                  asOptionalRecord(payload.channelData)?.[result.channel],
                );
                const appliedFilename =
                  urls.length === 1 ? normalizeOptionalString(channelData?.filename) : undefined;
                return urls.map((url) => ({
                  url,
                  appliedFilename:
                    appliedFilename ??
                    (url === SEND_BUFFER_MEDIA_URL
                      ? normalizeOptionalString(actionParams.filename)
                      : undefined),
                }));
              });
              const deliveredCount = sent?.mediaDelivered;
              const refused =
                typeof deliveredCount === "number" &&
                deliveredCount < media.length &&
                (!confirmed.length || confirmed.some((part) => part?.kind !== "unknown"));
              const mediaParts = confirmed.filter(
                (part) =>
                  part?.kind === "media" ||
                  part?.kind === "voice" ||
                  Boolean(normalizeOptionalString(part?.uploadedFilename)),
              );
              const names = refused
                ? []
                : Array.isArray(receipt?.uploadedFilenames)
                  ? receipt.uploadedFilenames.flatMap((value) => {
                      const name = normalizeOptionalString(value);
                      return name ? [basenameFromAnyPath(name)] : [];
                    })
                  : media.map(({ url, appliedFilename }, index) => {
                      const uploaded =
                        mediaParts.length === media.length
                          ? normalizeOptionalString(mediaParts[index]?.uploadedFilename)
                          : media.length === 1
                            ? mediaParts
                                .map((part) => normalizeOptionalString(part?.uploadedFilename))
                                .find(Boolean)
                            : undefined;
                      const name = uploaded ?? appliedFilename;
                      return name ? basenameFromAnyPath(name) : fileName(url);
                    });
              const text = payloads.map((p) => p.text).join("\n");
              const { channel } = result;
              const via =
                findChatChannelLabel(channel) ?? channel.charAt(0).toUpperCase() + channel.slice(1);
              const to = recipient
                ? escapeChatMarkdownText(recipient.replace(/\s+/gu, " "))
                : "another chat";
              const body = [text, names.join(", ")].filter(Boolean).join("\n");
              try {
                const { appendSentMessageReceipt } =
                  await import("../sessions/agent-session-transcript.js");
                await appendSentMessageReceipt({
                  target: { ...store, sessionKey, sessionId },
                  config: cfg,
                  runId: options?.runId,
                  toolCallId,
                  idempotencyKey: actionIdempotencyKey,
                  text: [`**To ${to} · ${via}**`, body].filter(Boolean).join("\n\n"),
                });
              } catch {
                logWarn("[message] Sent, but could not save the private transcript row.");
              }
            }
          }
          const messageDelivery = deliveryFact && {
            ...deliveryFact,
            ...(digests.size > 0
              ? {
                  [sentMediaDigestsKey]: digests,
                  allMediaDelivered:
                    Number(asOptionalRecord(result.payload)?.mediaDelivered) >=
                    (collectMessagingMediaUrlsFromRecord(actionParams).length || 1),
                }
              : {}),
          };
          const creationReplyTransport =
            result.kind === "action" &&
            isMessageToolConversationCreateActionName(result.action) &&
            messageDelivery?.primaryPlatformMessageId
              ? getChannelPlugin(result.channel)?.threading?.resolveReplyTransport?.({
                  cfg,
                  accountId: result.accountId ?? accountId,
                  sessionKey: options?.agentSessionKey,
                  currentMessageId: normalizeOptionalStringifiedId(toolContext?.currentMessageId),
                  to: toolContext?.currentMessagingTarget ?? toolContext?.currentChannelId,
                })
              : undefined;
          const adoptedThreadId = stringifyRouteThreadId(creationReplyTransport?.threadId);
          groupThread.record(result, sourceReply, currentSourceReply, sourceReplyFinal);
          embeddedMessageDelivery.recordSourceReplySettlement({
            result,
            delivery: messageDelivery,
            requestedText:
              typeof actionParams.message === "string" ? actionParams.message : undefined,
            currentSourceReply:
              currentSourceReply ||
              (adoptedThreadId !== undefined &&
                messageDelivery?.deliveredTargets?.length === 1 &&
                messageDelivery.deliveredTargets[0] === adoptedThreadId),
            final: sourceReplyFinal,
            operation: sourceReplyOperation,
            progress: sourceReplyProgress,
          });
          if (action === "poll-vote" && pollVoteEchoRoute && pollEchoSessionKey) {
            const details = toolResult?.details as { pollVotedOption?: unknown } | undefined;
            recordPollVote(pollEchoSessionKey, pollVoteEchoRoute, details?.pollVotedOption);
          }
          let response = toolResult ?? jsonResult(result.payload);
          if (fileOutput && !result.dryRun && !isToolResultError(response)) {
            const content = JSON.stringify(response.details ?? result.payload);
            const path = await writePrivateTempFile("message-read", content, {
              owner: outputOwner,
              ...(options?.sandboxRoot || options?.sandboxFsBridge
                ? { sandbox: { root: options.sandboxRoot, bridge: options.sandboxFsBridge } }
                : {}),
              assertCurrent: assertCaller,
              signal,
            });
            return jsonResult({ path, bytes: Buffer.byteLength(content) });
          }
          if (
            sandboxRoot &&
            result.kind === "action" &&
            !result.dryRun &&
            !isToolResultError(response)
          ) {
            const details = readToolResultDetails(response);
            const media = asOptionalRecord(details?.media);
            const sourcePath =
              media?.outbound === false
                ? (normalizeOptionalString(details?.path) ??
                  normalizeOptionalString(media.mediaUrl))
                : undefined;
            if (sourcePath && details && media) {
              const stagingCtx = {
                Provider: result.channel,
                Surface: result.channel,
                AccountId: result.accountId ?? accountId,
                media: [
                  {
                    path: sourcePath,
                    fileName: normalizeOptionalString(details.fileName),
                    contentType:
                      normalizeOptionalString(details.contentType) ??
                      normalizeOptionalString(media.contentType),
                  },
                ],
              };
              const preparedBridge =
                options?.sandboxFsBridge &&
                !options.sandboxFsBridge.resolvePath({ filePath: ".", cwd: sandboxRoot }).hostPath
                  ? options.sandboxFsBridge
                  : undefined;
              const { stageSandboxMedia } =
                await import("../../auto-reply/reply/stage-sandbox-media.js");
              const { staged, unavailable } = await stageSandboxMedia({
                ctx: stagingCtx,
                sessionCtx: stagingCtx,
                cfg,
                agentId: resolvedAgentId,
                sessionKey: options?.agentSessionKey ?? options?.runSessionKey,
                workspaceDir: sandboxRoot,
                preparedWorkspace: {
                  workspace: {
                    workspaceDir: sandboxRoot,
                    containerWorkdir: options?.sandboxContainerWorkdir,
                  },
                  assertCurrent: assertActionCurrent,
                  [Symbol.dispose]() {},
                },
                preparedBridge,
                abortSignal: signal,
                assertCurrent: assertActionCurrent,
              });
              const stagedPath = staged.get(0);
              const unavailableNote = unavailable?.get(0);
              if (stagedPath) {
                const nextDetails: Record<string, unknown> = {
                  ...details,
                  ...(typeof details.path === "string" ? { path: stagedPath } : {}),
                  media:
                    typeof media.mediaUrl === "string" ? { ...media, mediaUrl: stagedPath } : media,
                };
                response =
                  response.content.length === 1 &&
                  response.content[0]?.type === "text" &&
                  response.content[0].text === JSON.stringify(details)
                    ? jsonResult(nextDetails)
                    : { ...response, details: nextDetails };
              } else if (unavailableNote) {
                response = jsonResult({
                  ok: false,
                  ...(typeof details.fileId === "string" ? { fileId: details.fileId } : {}),
                  error: unavailableNote,
                });
              }
            }
          }
          if (sendRun) {
            const run = await startMessageSendRun(sendRun, result, toolCallId, signal);
            response = {
              ...response,
              content: [...response.content, { type: "text", text: JSON.stringify({ run }) }],
              details: { ...asOptionalRecord(response.details), run },
            };
          }
          const notice =
            result.kind === "send" && !result.dryRun ? result.normalization?.notice : undefined;
          return embeddedMessageDelivery.attachEmbeddedMessageDeliveryFact(
            notice
              ? { ...response, content: [...response.content, { type: "text", text: notice }] }
              : response,
            messageDelivery,
          );
        },
        signal,
      );
    },
  };
  return bindAgentToolAvailability(tool, {
    prepare(_preparedTool, callableTools) {
      sessionsSendCallable = callableTools.has("sessions_send");
    },
  });
}
