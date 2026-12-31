import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeArrayBackedTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import {
  ErrorCodes,
  errorShape,
  validateMessageActionParams,
  validateSendParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import {
  durableMessageBatchMayHaveReachedRecipient,
  sendDurableMessageBatchCore,
} from "../../channels/message/runtime.js";
import {
  dispatchChannelMessageAction,
  isFencedProviderReadAction,
} from "../../channels/plugins/message-action-dispatch.js";
import { isBoundThreadControl } from "../../channels/plugins/message-action-names.js";
import { resolveChannelThreadAddressing } from "../../channels/thread-addressing.js";
import { createChannelPartialDeliveryError } from "../../channels/turn/partial-delivery-error.js";
import { createOutboundSendDeps } from "../../cli/deps.js";
import { selectLiveRuntimeConfig } from "../../config/runtime-snapshot.js";
import { resolveOutboundChannelPlugin } from "../../infra/outbound/channel-resolution.js";
import {
  normalizeMessageActionInput,
  resolveImplicitMessageActionTarget,
} from "../../infra/outbound/message-action-normalization.js";
import {
  hydrateAttachmentParamsForAction,
  resolveAttachmentMediaPolicy,
} from "../../infra/outbound/message-action-params.js";
import { prepareMessageAgentBinding } from "../../infra/outbound/message-action-routing.js";
import { actionHasTarget } from "../../infra/outbound/message-action-spec.js";
import { enforceMessageActionAllowlist } from "../../infra/outbound/outbound-policy.js";
import {
  ensureOutboundSessionEntry,
  resolveOutboundSessionRoute,
} from "../../infra/outbound/outbound-session.js";
import { buildOutboundSessionContext } from "../../infra/outbound/session-context.js";
import { maybeResolvePluginMessagingTarget } from "../../infra/outbound/target-normalization.js";
import type { ResolvedMessagingTarget } from "../../infra/outbound/target-resolver.js";
import { resolveOutboundTarget } from "../../infra/outbound/targets.js";
import { getAgentScopedMediaLocalRoots } from "../../media/local-roots.js";
import { resolveAgentScopedOutboundMediaAccess } from "../../media/read-capability.js";
import { extractToolPayload } from "../../plugin-sdk/tool-payload.js";
import {
  isAgentHarnessSessionKey,
  resolveMissingAgentHarnessSessionError,
} from "../../sessions/agent-harness-session-key.js";
import {
  normalizeSessionKeyPreservingOpaquePeerIds,
  parseThreadSessionSuffix,
} from "../../sessions/session-key-utils.js";
import { withChannelReadAuthority } from "../../shared/channel-read-authority.js";
import { registerConfirmedThread } from "../conversation-list.js";
import { resolveGatewayConversationReadOrigin } from "../conversation-read-origin.js";
import { readInProcessSessionDeliveryGeneration } from "../in-process-session-delivery.js";
import { selectMessageActionRequesterIdentity } from "../message-action-turn-capability.js";
import { authorizeGatewaySessionCreation } from "../operator-role-policy.js";
import { ADMIN_SCOPE } from "../operator-scopes.js";
import { resolveSandboxedSessionCreation } from "../operator-session-run.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import { captureGatewayClientUploadCommitGuard } from "../upload-policy.js";
import {
  createMessageActionRuntimeAuthority,
  resolveAgentRuntimeMessageActionAuthorization,
  resolveAgentRuntimeMessageActionConfig,
  resolveTrustedMessageActionToolContext,
} from "./message-action-context.js";
import {
  buildGatewayDeliveryPayload,
  captureProgressPostMutation,
  createGatewayInflightAuthorityFailure,
  createGatewayInflightResult,
  createGatewayInflightSuccess,
  createGatewayInflightFailure,
  scheduleDeliveredSourceReplyTranscriptMirror,
} from "./message-operation-result.js";
import { withMessageOperationRoute } from "./message-operation-route.js";
import { respondError } from "./response.js";
import {
  resolveGatewayOutboundTarget,
  resolveRequestedChannel,
} from "./send-channel-resolution.js";
import { pollHandler } from "./send-poll.js";
import { authorizeMessageActionSendAgent } from "./send-role-authorization.js";
import type { GatewayRequestHandlers } from "./types.js";
import { assertValidParams } from "./validation.js";

export const sendHandlers: GatewayRequestHandlers = {
  "message.action": async ({
    params: request,
    respond,
    context,
    client,
    signal,
    sessionMutationCommitGuard,
  }) => {
    if (!assertValidParams(request, validateMessageActionParams, "message.action", respond)) {
      return;
    }
    const assertClientUploadAllowed = captureGatewayClientUploadCommitGuard({
      method: "message.action",
      requestParams: request,
      client,
      context,
    });
    const trustedContext = resolveTrustedMessageActionToolContext({ client, request });
    if (!trustedContext.ok) {
      respond(false, undefined, trustedContext.error);
      return;
    }
    const source = trustedContext.messageActionAuthorization?.channelReadSource;
    const scopedRead =
      source &&
      isFencedProviderReadAction(request.action) &&
      (!request.channel ||
        normalizeOptionalLowercaseString(request.channel) ===
          source.toolContext.currentChannelProvider)
        ? source
        : undefined;
    const conversationReadOrigin = resolveGatewayConversationReadOrigin({
      client,
      requestedOrigin: request.conversationReadOrigin,
    });
    const messageAuthority = createMessageActionRuntimeAuthority({
      client,
      sessionMutationCommitGuard,
      request,
      authorization: trustedContext.messageActionAuthorization,
      assertClientUploadAllowed,
    });
    const runId = client?.internal?.agentRuntimeIdentity?.operationalRunInstance.runId;
    const settleMutation = captureProgressPostMutation(runId, request.action);
    const assertDirectAdapterHandoff = messageAuthority.assertDirectAdapterHandoff;
    const onPlatformSendDispatch = messageAuthority.onPlatformSendDispatch;
    const downstreamToolContext = trustedContext.toolContext
      ? { ...trustedContext.toolContext, skipCrossContextDecoration: true as const }
      : undefined;
    const downstreamMessageActionAuthorization = trustedContext.messageActionAuthorization
      ? { ...trustedContext.messageActionAuthorization, toolContext: downstreamToolContext }
      : undefined;
    const sourceReplySessionKey = trustedContext.sourceReplySessionKey;
    let actionParams = request.params;
    let preparedThreadTarget: ResolvedMessagingTarget | undefined;
    await withMessageOperationRoute({
      context,
      prefix: "message.action",
      operation: request.action,
      idempotencyKey: request.idempotencyKey,
      respond,
      conversationReadOrigin,
      requestChannel: request.channel ?? scopedRead?.toolContext.currentChannelProvider,
      bindingAccountIds: [messageAuthority.routeAccountId, request.params.accountId],
      conflictMessage: "message.action accountId does not match params.accountId",
      authority: messageAuthority,
      assertNewInputAllowed: assertClientUploadAllowed,
      replayResults: !scopedRead && messageAuthority.assertReadCurrent === undefined,
      resolveChannel: async (requestChannel) => {
        const resolved = await resolveRequestedChannel({
          requestChannel,
          unsupportedMessage: (input) => `unsupported channel: ${input}`,
          context,
          config: trustedContext.messageActionConfig,
          rejectWebchatAsInternalOnly: true,
        });
        if ("error" in resolved) {
          respond(false, undefined, resolved.error);
          return undefined;
        }
        const { cfg: selectedCfg, channel } = resolved;
        const cfg = trustedContext.messageActionConfig ?? selectLiveRuntimeConfig(selectedCfg);
        const plugin = resolveOutboundChannelPlugin({ channel, cfg });
        const canonicalAction =
          ((request.action === "send" &&
            Boolean(
              plugin?.message?.send?.text ||
              plugin?.outbound?.sendText ||
              plugin?.outbound?.sendPayload,
            )) ||
            (request.action === "poll" && Boolean(plugin?.outbound?.sendPoll))) &&
          (!plugin?.actions?.handleAction ||
            plugin.actions.supportsAction?.({ action: request.action }) === false);
        if (!plugin || (!plugin.actions?.handleAction && !canonicalAction)) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            `Channel ${channel} does not support action ${request.action}.`,
          );
          return undefined;
        }
        const sessionKey = normalizeOptionalString(request.sessionKey);
        const requestedAgentId =
          normalizeOptionalString(request.agentId) ?? trustedContext.runtimeAgentId;
        const sessionOwner = sessionKey
          ? resolveRequestedSessionAgentId(cfg, sessionKey, requestedAgentId)
          : undefined;
        if (sessionOwner && !sessionOwner.ok) {
          respond(false, undefined, sessionOwner.error, { channel });
          return undefined;
        }
        const agentId = sessionOwner?.agentId ?? requestedAgentId;
        const sourceReplyOwner = sourceReplySessionKey
          ? resolveRequestedSessionAgentId(cfg, sourceReplySessionKey, agentId)
          : undefined;
        if (sourceReplyOwner && !sourceReplyOwner.ok) {
          respond(false, undefined, sourceReplyOwner.error, { channel });
          return undefined;
        }
        const sendAgentId = agentId ?? sourceReplyOwner?.agentId;
        // A thread address may require an account directory lookup before reservation.
        if (request.action === "send") {
          const agentAccessError = authorizeMessageActionSendAgent({
            cfg,
            client,
            agentId: sendAgentId,
          });
          if (agentAccessError) {
            respond(false, undefined, agentAccessError, { channel });
            return undefined;
          }
        }
        const needsDefaultTarget =
          canonicalAction &&
          request.action === "send" &&
          !normalizeOptionalString(request.params.target) &&
          !actionHasTarget("send", request.params, {
            channel,
            aliasSpec: plugin.actions?.messageActionTargetAliases?.send ?? null,
          }) &&
          !resolveImplicitMessageActionTarget(trustedContext.toolContext);
        return {
          cfg,
          channel,
          plugin,
          canonicalAction,
          sessionKey,
          agentId,
          sendAgentId,
          needsDefaultTarget,
        };
      },
      routeAccountIds: async (
        binding,
        { cfg, channel, plugin, sendAgentId, needsDefaultTarget },
      ) => {
        const selected = messageAuthority.routeAccountId ?? scopedRead?.requesterAccountId;
        const reserved = binding?.reservedRoute?.accountId;
        const { action } = request;
        const accountIds = [selected, request.params.accountId, reserved];
        const bindingAgent = selected || reserved || needsDefaultTarget ? undefined : sendAgentId;
        if (
          (action === "send" && !bindingAgent) ||
          (action !== "send" &&
            (conversationReadOrigin !== "direct-operator" || !isBoundThreadControl(action)))
        ) {
          return accountIds;
        }
        const normalized = normalizeMessageActionInput({
          action,
          args: { ...request.params, channel },
          directAdapter: true,
          toolContext: downstreamToolContext,
          threading: plugin.threading,
          targetAliasSpec: plugin.actions?.messageActionTargetAliases?.[action] ?? null,
        });
        if (action !== "send") {
          actionParams = normalized.args;
        }
        if (!bindingAgent) {
          return accountIds;
        }
        // Binding can read a provider directory before the runner checks policy.
        if (action === "send") {
          enforceMessageActionAllowlist({ cfg, agentId: bindingAgent, action });
        }
        const route = await prepareMessageAgentBinding({
          cfg,
          channel,
          action,
          plugin,
          agentId: bindingAgent,
          normalized,
          assertCurrent: assertDirectAdapterHandoff,
          signal,
          deferTarget: Boolean(messageAuthority.assertScheduledWriteCurrent),
        });
        preparedThreadTarget = route.preparedThreadTarget;
        if (preparedThreadTarget) {
          actionParams = normalized.args;
        }
        return [route.accountId];
      },
      work: async ({
        cfg,
        channel,
        plugin,
        canonicalAction,
        sessionKey,
        agentId,
        sendAgentId,
        needsDefaultTarget,
        accountId,
        effectiveAccountId,
        dedupeKey,
        authorize,
      }) => {
        try {
          return await withChannelReadAuthority(
            request.action === "download-file" || messageAuthority.assertReadCurrent
              ? assertDirectAdapterHandoff
              : undefined,
            async () => {
              if (accountId) {
                actionParams.accountId = accountId;
              }
              if (needsDefaultTarget) {
                const target = await resolveOutboundTarget({ channel, plugin, cfg, accountId });
                if (!target.ok) {
                  throw target.error;
                }
                actionParams.to = target.to;
              }
              const resolvedMediaAccess = resolveAgentScopedOutboundMediaAccess({
                cfg,
                agentId,
                sessionKey,
                messageProvider: sessionKey ? undefined : channel,
                accountId: sessionKey
                  ? (trustedContext.requesterAccountId ?? accountId)
                  : accountId,
                requesterSenderId: trustedContext.requesterSenderId,
                requesterSenderName: trustedContext.requesterSenderName,
                requesterSenderUsername: trustedContext.requesterSenderUsername,
                requesterSenderE164: trustedContext.requesterSenderE164,
              });
              const mediaAccess = {
                localRoots: resolvedMediaAccess.localRoots,
                ...(resolvedMediaAccess.workspaceDir
                  ? { workspaceDir: resolvedMediaAccess.workspaceDir }
                  : {}),
                ...(resolvedMediaAccess.blockedHostnames
                  ? { blockedHostnames: resolvedMediaAccess.blockedHostnames }
                  : {}),
              };
              if (request.action === "send") {
                await hydrateAttachmentParamsForAction({
                  cfg,
                  channel,
                  accountId,
                  args: actionParams,
                  action: "send",
                  assertClientUploadAllowed,
                  mediaPolicy: resolveAttachmentMediaPolicy({
                    mediaAccess: resolvedMediaAccess,
                  }),
                });
              }
              const sourceReplyMirror = {
                action: request.action,
                channel,
                actionParams,
                cfg,
                accountId,
                currentAccountId: trustedContext.requesterAccountId,
                sessionKey: sourceReplySessionKey ?? sessionKey,
                sessionId: trustedContext.sessionId,
                agentId,
                toolContext: trustedContext.toolContext,
                replyToIsExplicit: request.reply?.source === "explicit",
                idempotencyKey: request.idempotencyKey,
                toolCallId: trustedContext.sourceReplyToolCallId,
                sourceReplyFinal: trustedContext.sourceReplyFinal,
                runId,
              };
              if (!authorize()) {
                return createGatewayInflightAuthorityFailure({ context, dedupeKey, channel });
              }
              const gatewayClientScopes = client?.connect?.scopes ?? [];
              const inboundEventKind: "room_event" | "user_request" =
                request.inboundTurnKind === "room_event" ? "room_event" : "user_request";
              const actionContext = {
                channel,
                action: request.action as never,
                cfg,
                params: actionParams,
                abortSignal: signal,
                reply: request.reply,
                accountId,
                deliveryRetryOwner: trustedContext.runtimeAgentId ? ("caller" as const) : undefined,
                ...selectMessageActionRequesterIdentity(trustedContext),
                senderIsOwner: gatewayClientScopes.includes(ADMIN_SCOPE)
                  ? request.senderIsOwner === true
                  : false,
                conversationReadOrigin,
                sessionKey,
                sessionId: normalizeOptionalString(request.sessionId),
                inboundEventKind,
                agentId,
                mediaAccess,
                mediaLocalRoots: mediaAccess.localRoots,
                toolContext: downstreamToolContext,
                dryRun: false,
                messageActionAuthorization: downstreamMessageActionAuthorization,
                gatewayClientScopes,
                assertDirectAdapterHandoff,
                onPlatformSendDispatch,
                skipQueue:
                  client?.internal?.agentRuntimeIdentity !== undefined &&
                  (request.action === "send" ||
                    Boolean(trustedContext.messageActionAuthorization?.scheduled)),
              };
              let payload: unknown;
              let deliveredPayloads: readonly ReplyPayload[] | undefined;
              let confirmedParams: Readonly<Record<string, unknown>> = request.params;
              let confirmedAccountId = effectiveAccountId;
              const useMessageRunner = request.action === "send" || canonicalAction;
              if (useMessageRunner || scopedRead || messageAuthority.assertScheduledWriteCurrent) {
                const { runMessageAction } =
                  await import("../../infra/outbound/message-action-runner.js");
                const result = await runMessageAction({
                  ...actionContext,
                  sourceReplySessionKey,
                  gatewayOwnedDelivery: true,
                  preparedThreadTarget,
                  actionOrigin:
                    request.action === "send" && trustedContext.runtimeAgentId
                      ? ("message-tool" as const)
                      : undefined,
                  params: {
                    ...actionParams,
                    channel,
                    ...(accountId ? { accountId } : {}),
                    idempotencyKey: request.idempotencyKey,
                  },
                });
                payload = result.payload;
                if (result.kind === "send") {
                  deliveredPayloads = result.deliveredPayloads;
                  confirmedParams = { to: result.to, threadId: result.threadId };
                  confirmedAccountId = result.accountId ?? effectiveAccountId;
                }
                if (result.kind === "action") {
                  settleMutation?.(channel, accountId, result.toolResult);
                }
              } else {
                await messageAuthority.beforeDeliveryAttempt();
                assertDirectAdapterHandoff?.();
                const handled = await dispatchChannelMessageAction(actionContext);
                if (!handled) {
                  return createGatewayInflightResult({
                    context,
                    dedupeKey,
                    channel,
                    result: {
                      ok: false,
                      error: errorShape(
                        ErrorCodes.INVALID_REQUEST,
                        `Message action ${request.action} not supported for channel ${channel}.`,
                      ),
                    },
                  });
                }
                payload = extractToolPayload(handled);
                settleMutation?.(channel, accountId, handled);
              }
              try {
                const entry = plugin.threading?.resolveConfirmedThread?.({
                  cfg,
                  accountId: confirmedAccountId,
                  action: request.action,
                  params: confirmedParams,
                  result: payload,
                });
                if (entry) {
                  const owner = resolveRequestedSessionAgentId(cfg, sessionKey, sendAgentId);
                  if (
                    !owner.ok ||
                    authorizeMessageActionSendAgent({ cfg, client, agentId: owner.agentId })
                  ) {
                    throw new Error("The selected agent cannot register this thread.");
                  }
                  await registerConfirmedThread({
                    config: cfg,
                    agentId: owner.agentId,
                    plugin,
                    accountId: confirmedAccountId,
                    entry,
                    assertCurrent: () => {
                      if (
                        !authorize() ||
                        selectLiveRuntimeConfig(context.getRuntimeConfig()) !== cfg
                      ) {
                        throw new Error("The thread owner changed during delivery.");
                      }
                    },
                  });
                }
              } catch {
                const warning =
                  "The action succeeded but the thread address could not be saved. Keep the thread ID for discovery.";
                context.logGateway?.warn?.(warning, { channel, action: request.action });
                if (isRecord(payload)) {
                  payload = { ...payload, threadDiscoveryWarning: warning };
                }
              }
              await scheduleDeliveredSourceReplyTranscriptMirror({
                context,
                mirror: {
                  ...sourceReplyMirror,
                  deliveredPayload: payload,
                  ...(deliveredPayloads ? { deliveredPayloads } : {}),
                },
              });
              return request.action === "download-file"
                ? { ok: true, payload, meta: { channel } }
                : createGatewayInflightSuccess({ context, dedupeKey, payload, channel });
            },
            undefined,
            (result) => {
              if (request.action === "download-file" && result.ok) {
                createGatewayInflightSuccess({
                  context,
                  dedupeKey,
                  payload: result.payload,
                  channel,
                });
              }
            },
          );
        } catch (err) {
          return createGatewayInflightFailure({ context, dedupeKey, channel, err }, authorize);
        }
      },
    });
  },
  send: async ({ params: request, respond, context, client, sessionMutationCommitGuard }) => {
    if (!assertValidParams(request, validateSendParams, "send", respond)) {
      return;
    }
    const assertClientUploadAllowed = captureGatewayClientUploadCommitGuard({
      method: "send",
      requestParams: request,
      client,
      context,
    });
    const sessionGeneration = readInProcessSessionDeliveryGeneration(request);
    const to = normalizeOptionalString(request.to) ?? "";
    const message = request.message?.trim() ? request.message : "";
    const mediaUrl = normalizeOptionalString(request.mediaUrl);
    const mediaUrls = normalizeArrayBackedTrimmedStringList(request.mediaUrls);
    const buffer = readStringValue(request.buffer);
    if (!message && !mediaUrl && (mediaUrls?.length ?? 0) === 0 && !buffer) {
      respondError(
        respond,
        ErrorCodes.INVALID_REQUEST,
        "invalid send params: text or media is required",
      );
      return;
    }
    const requestedAccountId = normalizeOptionalString(request.accountId);
    const replyToId = normalizeOptionalString(request.replyToId);
    const threadId = normalizeOptionalString(request.threadId);
    const messageActionAuthorization = resolveAgentRuntimeMessageActionAuthorization(client);
    const messageActionConfig = resolveAgentRuntimeMessageActionConfig(client);
    const messageAuthority = createMessageActionRuntimeAuthority({
      client,
      sessionMutationCommitGuard,
      request: { action: "send", accountId: request.accountId, params: {} },
      authorization: messageActionAuthorization,
      assertClientUploadAllowed,
    });
    const hasAgentRuntimeAuthority = client?.internal?.agentRuntimeIdentity !== undefined;
    const assertDirectAdapterHandoff = messageAuthority.assertDirectAdapterHandoff;
    const onPlatformSendDispatch = messageAuthority.onPlatformSendDispatch;
    await withMessageOperationRoute({
      context,
      prefix: "send",
      idempotencyKey: request.idempotencyKey,
      respond,
      requestChannel: request.channel,
      bindingAccountIds: [request.accountId],
      routeAccountIds: (binding) => [requestedAccountId, binding?.reservedRoute?.accountId],
      conflictMessage: "send account selections do not match",
      authority: messageAuthority,
      assertNewInputAllowed: assertClientUploadAllowed,
      resolveChannel: async (requestChannel) => {
        const resolved = await resolveRequestedChannel({
          requestChannel,
          unsupportedMessage: (input) => `unsupported channel: ${input}`,
          context,
          config: messageActionConfig,
          rejectWebchatAsInternalOnly: true,
        });
        if ("error" in resolved) {
          respond(false, undefined, resolved.error, undefined);
          return undefined;
        }
        const { cfg, channel } = resolved;
        const plugin = resolveOutboundChannelPlugin({ channel, cfg });
        if (!plugin) {
          respondError(respond, ErrorCodes.INVALID_REQUEST, `unsupported channel: ${channel}`);
          return undefined;
        }
        return { cfg, channel, plugin };
      },
      work: async ({ cfg, channel, accountId, idem, dedupeKey, authorize }) => {
        try {
          const resolvedTarget = await resolveGatewayOutboundTarget({
            channel,
            to,
            cfg,
            accountId,
          });
          if (!resolvedTarget.ok) {
            return {
              ok: false,
              error: resolvedTarget.error,
              meta: { channel },
            };
          }
          const idLikeTarget = await withChannelReadAuthority(
            messageActionAuthorization?.scheduled ? assertDirectAdapterHandoff : undefined,
            () =>
              maybeResolvePluginMessagingTarget({
                cfg,
                channel,
                input: resolvedTarget.to,
                accountId,
                requireIdLike: true,
              }),
          );
          const deliveryTarget = idLikeTarget?.to ?? resolvedTarget.to;
          const providedSessionKey =
            normalizeSessionKeyPreservingOpaquePeerIds(request.sessionKey) || undefined;
          const explicitAgentId = normalizeOptionalString(request.agentId);
          const sessionOwner = providedSessionKey
            ? resolveRequestedSessionAgentId(cfg, providedSessionKey, explicitAgentId)
            : undefined;
          if (sessionOwner && !sessionOwner.ok) {
            return { ok: false, error: sessionOwner.error, meta: { channel } };
          }
          let effectiveAgentId = explicitAgentId ?? sessionOwner?.agentId;
          if (!effectiveAgentId) {
            const implicitAgent = resolveRequestedSessionAgentId(cfg, "main");
            if (!implicitAgent.ok) {
              return { ok: false, error: implicitAgent.error, meta: { channel } };
            }
            effectiveAgentId = implicitAgent.agentId;
          }
          const sendArgs: Record<string, unknown> = {
            mediaUrl,
            mediaUrls,
            buffer,
            filename: normalizeOptionalString(request.filename),
            contentType: normalizeOptionalString(request.contentType),
          };
          await hydrateAttachmentParamsForAction({
            cfg,
            channel,
            accountId,
            args: sendArgs,
            action: "send",
            assertClientUploadAllowed,
            mediaPolicy: resolveAttachmentMediaPolicy({
              mediaLocalRoots: getAgentScopedMediaLocalRoots(cfg, effectiveAgentId),
            }),
          });
          const hydratedMediaUrl = normalizeOptionalString(sendArgs.mediaUrl);
          const hydratedMediaUrls = normalizeArrayBackedTrimmedStringList(sendArgs.mediaUrls);
          const outboundDeps = context.deps ? createOutboundSendDeps(context.deps) : undefined;
          const outboundPayloads = [
            {
              text: message,
              mediaUrl: hydratedMediaUrl,
              mediaUrls: hydratedMediaUrls,
              ...(request.asVoice === true ? { audioAsVoice: true } : {}),
            },
          ];
          const derivedRoute = await resolveOutboundSessionRoute({
            cfg,
            channel,
            agentId: effectiveAgentId,
            accountId,
            target: deliveryTarget,
            currentSessionKey: providedSessionKey,
            resolvedTarget: idLikeTarget,
            replyToId,
            threadId,
            assertDirectAdapterHandoff,
          });
          const providedSessionBaseKey =
            parseThreadSessionSuffix(providedSessionKey).baseSessionKey ?? providedSessionKey;
          const shouldUseDerivedThreadSessionKey =
            resolveChannelThreadAddressing(channel) === "message" &&
            Boolean(providedSessionKey) &&
            Boolean(normalizeOptionalString(derivedRoute?.threadId)) &&
            normalizeOptionalLowercaseString(derivedRoute?.baseSessionKey) ===
              normalizeOptionalLowercaseString(providedSessionBaseKey) &&
            normalizeOptionalLowercaseString(derivedRoute?.sessionKey) !== providedSessionKey;
          const outboundSessionKey = shouldUseDerivedThreadSessionKey
            ? derivedRoute?.sessionKey
            : (providedSessionKey ?? derivedRoute?.sessionKey);
          if (outboundSessionKey) {
            const agentAccessError = authorizeGatewaySessionCreation({
              cfg,
              client,
              agentId: effectiveAgentId,
            });
            if (agentAccessError) {
              return { ok: false, error: agentAccessError, meta: { channel } };
            }
          }
          if (outboundSessionKey && isAgentHarnessSessionKey(outboundSessionKey)) {
            const { canonicalKey, entry } = await loadGatewaySessionEntryReadOnlyInWorker({
              cfg,
              key: outboundSessionKey,
              assertActive: assertDirectAdapterHandoff,
              excludeInternalEffects: true,
            });
            const missingHarnessSessionError = resolveMissingAgentHarnessSessionError(
              canonicalKey,
              entry,
            );
            if (missingHarnessSessionError) {
              return {
                ok: false,
                error: errorShape(ErrorCodes.INVALID_REQUEST, missingHarnessSessionError),
                meta: { channel },
              };
            }
          }
          let outboundRoutePersisted = false;
          const commitOutboundSessionRoute = async () => {
            if (outboundRoutePersisted || !derivedRoute) {
              return;
            }
            outboundRoutePersisted = true;
            await ensureOutboundSessionEntry({
              cfg,
              channel,
              accountId,
              route: derivedRoute,
              workerGuard: { assertCurrent: assertDirectAdapterHandoff },
              creation: resolveSandboxedSessionCreation(client, cfg),
              sourceSessionKey: client?.internal?.agentRuntimeIdentity?.sessionKey,
            });
          };
          const outboundSession = buildOutboundSessionContext({
            cfg,
            agentId: effectiveAgentId,
            sessionKey: client?.internal?.agentRuntimeIdentity?.sessionKey,
            policySessionKey: outboundSessionKey,
            conversationType: derivedRoute?.chatType,
          });
          if (!authorize()) {
            return createGatewayInflightAuthorityFailure({ context, dedupeKey, channel });
          }
          await messageAuthority.beforeDeliveryAttempt();
          assertDirectAdapterHandoff?.();
          const send = await sendDurableMessageBatchCore(
            {
              cfg,
              channel,
              to: deliveryTarget,
              accountId,
              payloads: outboundPayloads,
              replyToId: replyToId ?? null,
              session: outboundSession,
              gifPlayback: request.gifPlayback,
              forceDocument: request.forceDocument,
              threadId: derivedRoute?.threadId ?? threadId ?? null,
              deps: outboundDeps,
              gatewayClientScopes: client?.connect?.scopes ?? [],
              silent: request.silent,
              formatting: request.parseMode ? { parseMode: request.parseMode } : undefined,
              ...(sessionGeneration
                ? {
                    deliveryIntentId: idem,
                    reusePendingDeliveryIntent: true,
                    durability: "required" as const,
                  }
                : {}),
              onDeliveryResult: commitOutboundSessionRoute,
              onPlatformSendDispatch,
              assertDirectAdapterHandoff,
              skipQueue: hasAgentRuntimeAuthority,
              transcriptRoute: derivedRoute ?? undefined,
            },
            undefined,
            undefined,
            sessionGeneration,
          );
          if (send.status === "sent" || send.status === "partial_failed") {
            await commitOutboundSessionRoute();
          }
          if (send.status === "failed") {
            throw send.error;
          }
          if (send.status === "partial_failed") {
            throw createChannelPartialDeliveryError(send.error, {
              messageIds: send.results.map((result) => result.messageId),
              receipt: send.receipt,
              visibleReplySent: true,
            });
          }
          if (
            send.status === "suppressed" &&
            send.reason === "cancelled_by_message_sending_hook" &&
            !durableMessageBatchMayHaveReachedRecipient(send)
          ) {
            if (!authorize()) {
              return createGatewayInflightAuthorityFailure({ context, dedupeKey, channel });
            }
            return createGatewayInflightResult({
              context,
              dedupeKey,
              channel,
              result: {
                ok: false,
                error: errorShape(
                  ErrorCodes.INVALID_REQUEST,
                  "Message was suppressed by a message_sending hook.",
                  {
                    retryable: false,
                    details: { deliveryStatus: "suppressed", suppressionReason: send.reason },
                  },
                ),
              },
            });
          }
          const results = send.status === "sent" ? send.results : [];

          const result = results.at(-1);
          if (!result) {
            throw new Error("No delivery result");
          }
          const payload = buildGatewayDeliveryPayload({ runId: idem, channel, result });
          return createGatewayInflightSuccess({
            context,
            dedupeKey,
            payload,
            channel,
          });
        } catch (err) {
          return createGatewayInflightFailure({ context, dedupeKey, channel, err }, authorize);
        }
      },
    });
  },
  poll: pollHandler,
};
