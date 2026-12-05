import { logTypingFailure } from "openclaw/plugin-sdk/channel-feedback";
import {
  createChannelPartialDeliveryError,
  formatInboundMediaUnavailableText,
  createChannelInboundEnvelopeBuilderAsync,
  type ChannelInboundMediaInput,
} from "openclaw/plugin-sdk/channel-inbound";
import type {
  ChannelIngressContextBinding,
  ResolvedChannelMessageIngress,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import { createMessageReceiptFromOutboundResults } from "openclaw/plugin-sdk/channel-outbound";
import { createChannelPairingController } from "openclaw/plugin-sdk/channel-pairing";
import { isAbortRequestText } from "openclaw/plugin-sdk/command-primitives-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { channelReadyPatch } from "openclaw/plugin-sdk/gateway-runtime";
import { resolveOutboundMediaAccessForConfig } from "openclaw/plugin-sdk/outbound-media";
import {
  deliverTextOrMediaReply,
  getReplyPayloadTtsSupplement,
  resolveSendableOutboundReplyParts,
} from "openclaw/plugin-sdk/reply-payload";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { sleepWithAbort, waitForAbortSignal } from "openclaw/plugin-sdk/runtime-env";
import {
  resolveDefaultGroupPolicy,
  warnMissingProviderGroupPolicyFallbackOnce,
} from "openclaw/plugin-sdk/runtime-group-policy";
import {
  normalizeOptionalString,
  normalizeStringEntries,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { registerPluginHttpRoute, resolveWebhookPath } from "openclaw/plugin-sdk/webhook-ingress";
import type { ResolvedZaloAccount } from "./accounts.js";
import {
  ZaloApiError,
  deleteWebhook,
  getWebhookInfo,
  getUpdates,
  sendChatAction,
  sendMessage,
  sendPhoto,
  setWebhook,
  type ZaloFetch,
  type ZaloMessage,
  type ZaloUpdate,
} from "./api.js";
import { resolveZaloRuntimeGroupPolicy, zaloIngressIdentity } from "./group-access.js";
import type { ZaloRuntimeEnv, ZaloStatusSink } from "./monitor.types.js";
import {
  prepareHostedZaloMediaUrl,
  resolveHostedZaloMediaRoutePrefix,
  tryHandleHostedZaloMediaRequest,
} from "./outbound-media.js";
import { resolveZaloProxyFetch } from "./proxy.js";
import { getZaloRuntime } from "./runtime.js";
import { formatZaloTarget } from "./target.js";
import type { ZaloWebhookIngressLifecycle } from "./webhook-spool.js";

const ZALO_MEDIA_READ_IDLE_TIMEOUT_MS = 30_000;
const ZALO_MEDIA_RESPONSE_HEADER_TIMEOUT_MS = 120_000;

type ZaloMonitorOptions = {
  token: string;
  account: ResolvedZaloAccount;
  config: OpenClawConfig;
  runtime: ZaloRuntimeEnv;
  abortSignal: AbortSignal;
  useWebhook?: boolean;
  webhookUrl?: string;
  webhookSecret?: string;
  webhookPath?: string;
  fetcher?: ZaloFetch;
  statusSink?: ZaloStatusSink;
};

const ZALO_TEXT_LIMIT = 2000;
const DEFAULT_MEDIA_MAX_MB = 5;
const WEBHOOK_CLEANUP_TIMEOUT_MS = 5_000;
const ZALO_TYPING_TIMEOUT_MS = 5_000;
const UNIX_MILLISECONDS_THRESHOLD = 1_000_000_000_000;

type ZaloCoreRuntime = ReturnType<typeof getZaloRuntime>;
type ZaloProcessingContext = {
  token: string;
  account: ResolvedZaloAccount;
  config: OpenClawConfig;
  runtime: ZaloRuntimeEnv;
  core: ZaloCoreRuntime;
  mediaMaxMb: number;
  canHostMedia: boolean;
  webhookUrl?: string;
  webhookPath?: string;
  statusSink?: ZaloStatusSink;
  fetcher?: ZaloFetch;
  turnAdoptionLifecycle?: ZaloWebhookIngressLifecycle;
};

type ZaloUpdateProcessingParams = ZaloProcessingContext & {
  update: ZaloUpdate;
};
function resolveZaloTimestampMs(date: number | undefined): number | undefined {
  if (!date) {
    return undefined;
  }
  return date >= UNIX_MILLISECONDS_THRESHOLD ? date : date * 1000;
}

type ZaloMessagePipelineParams = ZaloProcessingContext & {
  message: ZaloMessage;
  text?: string;
  agentBody?: string;
  mediaKind?: ChannelInboundMediaInput["kind"];
  mediaPath?: string;
  mediaType?: string;
  authorization?: ZaloMessageAuthorizationResult;
};
type ZaloMessageAuthorizationResult = {
  resolveChannelIngress: (
    contextBinding: ChannelIngressContextBinding,
  ) => Promise<ResolvedChannelMessageIngress>;
  chatId: string;
  isGroup: boolean;
  rawBody: string;
  senderId: string;
  senderName: string | undefined;
};

function formatZaloError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? `${error.name}: ${error.message}`;
  }
  return String(error);
}

function describeWebhookTarget(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

function logVerbose(core: ZaloCoreRuntime, runtime: ZaloRuntimeEnv, message: string): void {
  if (core.logging.shouldLogVerbose()) {
    runtime.log?.(`[zalo] ${message}`);
  }
}

function withZaloRouteFallback(handle: typeof tryHandleHostedZaloMediaRequest) {
  return async (req: Parameters<typeof handle>[0], res: Parameters<typeof handle>[1]) => {
    const handled = await handle(req, res);
    if (!handled && !res.headersSent) {
      res.statusCode = 404;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("Not Found");
    }
  };
}

async function processUpdate(params: ZaloUpdateProcessingParams): Promise<void> {
  const { update, ...sharedContext } = params;
  const { account, core, runtime } = sharedContext;
  const { event_name, message } = update;
  if (!message) {
    return undefined;
  }

  switch (event_name) {
    case "message.text.received":
    case "message.unsupported.received":
      if (message.text?.trim()) {
        await processMessageWithPipeline({ message, text: message.text, ...sharedContext });
      } else if (event_name === "message.unsupported.received") {
        runtime.log?.(
          `[${account.accountId}] Zalo unsupported message has no recoverable text; ask the sender to resend as plain text.`,
        );
      }
      break;
    case "message.image.received":
      await handleImageMessage({
        message,
        ...sharedContext,
      });
      break;
    case "message.sticker.received":
      logVerbose(core, runtime, `[${account.accountId}] Received sticker from ${message.from.id}`);
      break;
  }
}

async function handleImageMessage(
  params: ZaloProcessingContext & { message: ZaloMessage },
): Promise<void> {
  const { message, mediaMaxMb, account, core, runtime } = params;
  const { photo_url, caption } = message;
  const authorization = await authorizeZaloMessage({
    ...params,
    text: caption,
    mediaKind: "image",
  });
  if (!authorization) {
    return;
  }

  let mediaPath: string | undefined;
  let mediaType: string | undefined;

  if (photo_url) {
    try {
      const maxBytes = mediaMaxMb * 1024 * 1024;
      // Without header/idle deadlines, a stalled photo_url host can block inbound
      // image preprocessing indefinitely (idle timeout never starts).
      const saved = await core.channel.media.saveRemoteMedia({
        url: photo_url,
        maxBytes,
        responseHeaderTimeoutMs: ZALO_MEDIA_RESPONSE_HEADER_TIMEOUT_MS,
        readIdleTimeoutMs: ZALO_MEDIA_READ_IDLE_TIMEOUT_MS,
      });
      mediaPath = saved.path;
      mediaType = saved.contentType;
    } catch {
      runtime.error?.(`[${account.accountId}] Failed to download Zalo image`);
    }
  }

  const agentBody = mediaPath
    ? authorization.rawBody
    : formatInboundMediaUnavailableText({
        body: authorization.rawBody,
        notice: "[zalo image attachment unavailable]",
      });

  await processMessageWithPipeline({
    ...params,
    authorization,
    agentBody,
    mediaKind: "image",
    text: caption,
    mediaPath,
    mediaType,
  });
}

async function authorizeZaloMessage(
  params: ZaloMessagePipelineParams,
): Promise<ZaloMessageAuthorizationResult | undefined> {
  const { message, account, config, runtime, core, text, token, statusSink, fetcher } = params;
  const pairing = createChannelPairingController({
    core,
    channel: "zalo",
    accountId: account.accountId,
  });
  const { from, chat } = message;

  const isGroup = chat.chat_type === "GROUP";
  const chatId = chat.id;
  const senderId = from.id;
  const senderName = from.display_name ?? from.name;

  const dmPolicy = account.config.dmPolicy ?? "pairing";
  const defaultGroupPolicy = resolveDefaultGroupPolicy(config);
  const rawBody = text?.trim() ?? "";
  const { groupPolicy, providerMissingFallbackApplied } = resolveZaloRuntimeGroupPolicy({
    providerConfigPresent: config.channels?.zalo !== undefined,
    groupPolicy: account.config.groupPolicy,
    defaultGroupPolicy,
  });
  const shouldComputeAuth = core.channel.commands.shouldComputeCommandAuthorized(rawBody, config);
  const resolveChannelIngress = async (contextBinding?: ChannelIngressContextBinding) =>
    await core.channel.inbound.ingress.resolveStable({
      channelId: "zalo",
      accountId: account.accountId,
      identity: zaloIngressIdentity,
      cfg: config,
      readStoreAllowFrom: async () => await pairing.readAllowFromStore(),
      subject: { stableId: senderId },
      conversation: {
        kind: isGroup ? "group" : "direct",
        id: chatId,
      },
      contextBinding,
      providerMissingFallbackApplied,
      dmPolicy,
      groupPolicy,
      policy: { groupAllowFromFallbackToAllowFrom: true },
      allowFrom: normalizeStringEntries(account.config.allowFrom),
      groupAllowFrom: normalizeStringEntries(account.config.groupAllowFrom),
      command: shouldComputeAuth ? {} : undefined,
    });
  const access = await resolveChannelIngress();
  const senderAccess = access.senderAccess;
  if (isGroup) {
    warnMissingProviderGroupPolicyFallbackOnce({
      providerMissingFallbackApplied: senderAccess.providerMissingFallbackApplied,
      providerKey: "zalo",
      accountId: account.accountId,
      log: (messageValue) => logVerbose(core, runtime, messageValue),
    });
    if (!senderAccess.allowed) {
      if (senderAccess.reasonCode === "group_policy_disabled") {
        logVerbose(core, runtime, `zalo: drop group ${chatId} (groupPolicy=disabled)`);
      } else if (senderAccess.reasonCode === "group_policy_empty_allowlist") {
        logVerbose(
          core,
          runtime,
          `zalo: drop group ${chatId} (groupPolicy=allowlist, no groupAllowFrom)`,
        );
      } else if (senderAccess.reasonCode === "group_policy_not_allowlisted") {
        logVerbose(core, runtime, `zalo: drop group sender ${senderId} (groupPolicy=allowlist)`);
      }
      return undefined;
    }
  }

  if (
    !isGroup &&
    senderAccess.decision === "block" &&
    senderAccess.reasonCode === "dm_policy_disabled"
  ) {
    logVerbose(core, runtime, `Blocked zalo DM from ${senderId} (dmPolicy=disabled)`);
    return undefined;
  }
  if (!isGroup && senderAccess.decision !== "allow") {
    if (dmPolicy === "pairing") {
      await pairing.issueChallenge({
        senderId,
        senderIdLine: `Your Zalo user id: ${senderId}`,
        meta: { name: senderName },
        onCreated: () => {
          logVerbose(core, runtime, `zalo pairing request sender=${senderId}`);
        },
        sendPairingReply: async (textLocal) => {
          await sendMessage(
            token,
            {
              chat_id: chatId,
              text: textLocal,
            },
            fetcher,
          );
          statusSink?.({ lastOutboundAt: Date.now() });
        },
        onReplyError: (err) => {
          logVerbose(core, runtime, `zalo pairing reply failed for ${senderId}: ${String(err)}`);
        },
      });
    } else {
      logVerbose(
        core,
        runtime,
        `Blocked unauthorized zalo sender ${senderId} (dmPolicy=${dmPolicy})`,
      );
    }
    return undefined;
  }

  return {
    resolveChannelIngress,
    chatId,
    isGroup,
    rawBody,
    senderId,
    senderName,
  };
}

async function processMessageWithPipeline(params: ZaloMessagePipelineParams): Promise<void> {
  const {
    message,
    token,
    account,
    config,
    runtime,
    core,
    mediaPath,
    mediaKind,
    mediaType,
    statusSink,
    fetcher,
    agentBody: agentBodyOverride,
    authorization: authorizationOverride,
  } = params;
  const { message_id, date } = message;
  const authorization = authorizationOverride ?? (await authorizeZaloMessage(params));
  if (!authorization) {
    return;
  }
  const { isGroup, chatId, senderId, senderName, rawBody } = authorization;
  const agentBody = agentBodyOverride ?? rawBody;
  const chatKind = isGroup ? "group" : "direct";
  const replyTo = formatZaloTarget(chatKind, chatId);

  const route = resolveAgentRoute({
    cfg: config,
    channel: "zalo",
    accountId: account.accountId,
    peer: { kind: chatKind, id: chatId },
  });
  const channelIngress = await authorization.resolveChannelIngress({
    agentId: route.agentId,
    sessionKey: route.sessionKey,
    messageId: message_id,
    inboundEventKind: "user_request",
  });
  if (!channelIngress.senderAccess.allowed) {
    logVerbose(core, runtime, `zalo: authorization changed before dispatch for ${senderId}`);
    return;
  }
  const commandAuthorized = channelIngress.commandAccess.requested
    ? channelIngress.commandAccess.authorized
    : undefined;

  if (
    isGroup &&
    core.channel.commands.isControlCommandMessage(rawBody, config) &&
    commandAuthorized !== true
  ) {
    logVerbose(core, runtime, `zalo: drop control command from unauthorized sender ${senderId}`);
    return;
  }

  const fromLabel = isGroup ? `group:${chatId}` : senderName || `user:${senderId}`;
  const timestamp = resolveZaloTimestampMs(date);
  const buildEnvelope = await createChannelInboundEnvelopeBuilderAsync({ cfg: config, route });
  const body = buildEnvelope({
    channel: "Zalo",
    from: fromLabel,
    timestamp,
    body: agentBody,
  });

  const ctxPayload = core.channel.inbound.buildContext({
    channelIngress,
    channel: "zalo",
    accountId: route.accountId,
    messageId: message_id,
    timestamp,
    from: isGroup ? replyTo : formatZaloTarget("direct", senderId),
    sender: {
      id: senderId,
      name: senderName || undefined,
    },
    conversation: {
      kind: chatKind,
      id: chatId,
      label: fromLabel,
    },
    route: {
      agentId: route.agentId,
      dmScope: route.dmScope,
      accountId: route.accountId,
      routeSessionKey: route.sessionKey,
    },
    reply: { to: replyTo },
    message: {
      body,
      bodyForAgent: agentBody,
      rawBody,
      commandBody: rawBody,
    },
    media:
      mediaKind || mediaPath || mediaType
        ? [
            {
              path: mediaPath,
              url: mediaPath,
              contentType: mediaType,
              kind: mediaKind ?? undefined,
            },
          ]
        : undefined,
    extra: {
      CommandAuthorized: commandAuthorized,
      GroupSubject: undefined,
    },
  });

  const tableMode = core.channel.text.resolveMarkdownTableMode({
    cfg: config,
    channel: "zalo",
    accountId: account.accountId,
  });
  const replyPipeline = {
    typing: {
      start: async () => {
        await sendChatAction(
          token,
          {
            chat_id: chatId,
            action: "typing",
          },
          fetcher,
          ZALO_TYPING_TIMEOUT_MS,
        );
      },
      onStartError: (err: unknown) => {
        logTypingFailure({
          log: (messageLocal) => logVerbose(core, runtime, messageLocal),
          channel: "zalo",
          action: "start",
          target: chatId,
          error: err,
        });
      },
    },
  };

  await core.channel.inbound.dispatch({
    cfg: config,
    channel: "zalo",
    accountId: account.accountId,
    route: { agentId: route.agentId, dmScope: route.dmScope, sessionKey: route.sessionKey },
    ctxPayload,
    delivery: {
      preparePayload: (payload) => {
        if (!payload.text) {
          return payload;
        }
        return {
          ...payload,
          text: core.channel.text.convertMarkdownTables(payload.text, tableMode),
        };
      },
      durable: (payload, info) => {
        if (info.kind !== "final") {
          return false;
        }
        const reply = resolveSendableOutboundReplyParts(payload);
        if (reply.hasMedia || !reply.hasText) {
          return false;
        }
        return { to: replyTo };
      },
      deliver: async (payload) => {
        const { webhookUrl, webhookPath, canHostMedia } = params;
        const proxyUrl = account.config.proxy;
        const mediaMaxBytes = params.mediaMaxMb * 1024 * 1024;
        const accountId = account.accountId;
        const reply = resolveSendableOutboundReplyParts(payload);
        const chunkMode = core.channel.text.resolveChunkMode(config, "zalo", accountId);
        const acceptedMessageIds: string[] = [];
        let visibleReplySent = false;
        const ttsSupplement = getReplyPayloadTtsSupplement(payload);
        const directRemoteMediaUrls = reply.mediaUrls.filter((mediaUrl) => {
          try {
            const parsed = new URL(mediaUrl);
            return parsed.protocol === "http:" || parsed.protocol === "https:";
          } catch {
            return false;
          }
        });
        const dropUnsupportedTtsMedia =
          !canHostMedia &&
          ttsSupplement !== undefined &&
          directRemoteMediaUrls.length < reply.mediaUrls.length;
        const deliveryText =
          dropUnsupportedTtsMedia && ttsSupplement.visibleTextAlreadyDelivered === true
            ? ""
            : dropUnsupportedTtsMedia && !reply.hasText
              ? ttsSupplement.spokenText
              : reply.text;
        const deliveryPayload = dropUnsupportedTtsMedia
          ? { ...payload, mediaUrl: undefined, mediaUrls: directRemoteMediaUrls }
          : payload;
        const recordAcceptedSend = (result: Awaited<ReturnType<typeof sendMessage>>) => {
          const messageId = result.result?.message_id;
          if (messageId) {
            acceptedMessageIds.push(messageId);
          }
          visibleReplySent = true;
          statusSink?.({ lastOutboundAt: Date.now() });
        };
        try {
          await deliverTextOrMediaReply({
            payload: deliveryPayload,
            text: deliveryText,
            chunkText: (value) =>
              core.channel.text.chunkMarkdownTextWithMode(value, ZALO_TEXT_LIMIT, chunkMode),
            sendText: async (chunk) => {
              recordAcceptedSend(
                await sendMessage(token, { chat_id: chatId, text: chunk }, fetcher),
              );
            },
            sendMedia: async ({ mediaUrl, caption }) => {
              const sendableMediaUrl =
                canHostMedia && webhookUrl && webhookPath
                  ? await prepareHostedZaloMediaUrl({
                      mediaUrl,
                      webhookUrl,
                      webhookPath,
                      maxBytes: mediaMaxBytes,
                      mediaAccess: resolveOutboundMediaAccessForConfig(config),
                      proxyUrl,
                    })
                  : mediaUrl;
              recordAcceptedSend(
                await sendPhoto(
                  token,
                  { chat_id: chatId, photo: sendableMediaUrl, caption },
                  fetcher,
                ),
              );
            },
          });
        } catch (error) {
          if (!visibleReplySent) {
            throw error;
          }
          // Preserve accepted provider identities so recovery never duplicates a visible partial send.
          const receipt = createMessageReceiptFromOutboundResults({
            results: acceptedMessageIds.map((messageId) => ({ channel: "zalo", messageId })),
            kind: reply.hasMedia ? "media" : "text",
          });
          throw createChannelPartialDeliveryError(error, {
            messageIds: acceptedMessageIds,
            receipt,
            visibleReplySent: true,
          });
        }
      },
      onDelivered: (_payload, _info, result) => {
        if (result?.visibleReplySent !== false) {
          statusSink?.({ lastOutboundAt: Date.now() });
        }
      },
      onError: (err, info) => {
        runtime.error?.(`[${account.accountId}] Zalo ${info.kind} reply failed: ${String(err)}`);
      },
    },
    replyPipeline,
    record: {
      onRecordError: (err) => {
        runtime.error?.(`zalo: failed updating session meta: ${String(err)}`);
      },
    },
    ...(params.turnAdoptionLifecycle
      ? { turnAdoptionLifecycle: params.turnAdoptionLifecycle }
      : {}),
  });
}

export async function monitorZaloProvider(options: ZaloMonitorOptions): Promise<void> {
  const {
    token,
    account,
    config,
    runtime,
    abortSignal,
    useWebhook,
    webhookUrl,
    webhookSecret,
    webhookPath,
    statusSink,
    fetcher: fetcherOverride,
  } = options;

  const core = getZaloRuntime();
  // A non-positive cap cannot bound a transfer, so treat it as unset: `??` alone
  // keeps 0/negatives and turns every inbound download and hosted outbound send
  // into a 0-byte limit the media core rejects.
  const configuredMediaMaxMb = account.config.mediaMaxMb;
  const effectiveMediaMaxMb =
    configuredMediaMaxMb !== undefined && configuredMediaMaxMb > 0
      ? configuredMediaMaxMb
      : DEFAULT_MEDIA_MAX_MB;
  const fetcher = fetcherOverride ?? resolveZaloProxyFetch(account.config.proxy);
  const mode = useWebhook ? "webhook" : "polling";
  const effectiveWebhookUrl = normalizeOptionalString(webhookUrl ?? account.config.webhookUrl);
  const effectiveWebhookPath =
    effectiveWebhookUrl || webhookPath?.trim() || account.config.webhookPath?.trim()
      ? (resolveWebhookPath({
          webhookPath: webhookPath ?? account.config.webhookPath,
          webhookUrl: effectiveWebhookUrl,
          defaultPath: null,
        }) ?? undefined)
      : undefined;
  const canHostMedia = Boolean(effectiveWebhookUrl && effectiveWebhookPath);
  const hostedMediaRoutePath =
    canHostMedia && effectiveWebhookUrl
      ? resolveHostedZaloMediaRoutePrefix({
          webhookUrl: effectiveWebhookUrl,
          webhookPath: effectiveWebhookPath,
        })
      : undefined;

  const stopHandlers: Array<() => void> = [];
  let stopIngress: (() => Promise<void>) | undefined;
  let cleanupWebhook: (() => Promise<void>) | undefined;

  const stop = () => {
    for (const handler of stopHandlers.splice(0)) {
      handler();
    }
  };
  const stopOnAbort = () => {
    if (!useWebhook) {
      stop();
    }
  };

  if (abortSignal.aborted) {
    // Return before acquiring routes or polling for an already-aborted monitor.
    stopOnAbort();
    return;
  }
  abortSignal.addEventListener("abort", stopOnAbort, { once: true });

  runtime.log?.(
    `[${account.accountId}] Zalo provider init mode=${mode} mediaMaxMb=${String(effectiveMediaMaxMb)}`,
  );

  const processingContext: ZaloProcessingContext = {
    token,
    account,
    config,
    runtime,
    core,
    mediaMaxMb: effectiveMediaMaxMb,
    canHostMedia,
    webhookUrl: effectiveWebhookUrl,
    webhookPath: effectiveWebhookPath,
    statusSink,
    fetcher,
  };

  try {
    if (hostedMediaRoutePath) {
      const unregisterHostedMediaRoute = registerPluginHttpRoute({
        auth: "plugin",
        match: "prefix",
        path: hostedMediaRoutePath,
        pluginId: "zalo",
        source: "zalo-hosted-media",
        log: runtime.log,
        reuseExistingSameOwner: true,
        throwOnFailure: true,
        handler: withZaloRouteFallback(tryHandleHostedZaloMediaRequest),
      });
      stopHandlers.push(unregisterHostedMediaRoute);
    }

    const startIngress = async () => {
      const { createZaloWebhookIngress } = (await import("./webhook-spool.js"))
        .zaloWebhookIngressRuntime;
      const ingress = createZaloWebhookIngress({
        accountId: account.accountId,
        mode,
        runtime,
        deliver: async (update, turnAdoptionLifecycle) => {
          if (useWebhook) {
            statusSink?.({ lastInboundAt: Date.now() });
          }
          await processUpdate({ ...processingContext, update, turnAdoptionLifecycle });
        },
      });
      ingress.start();
      stopIngress = ingress.stop;
      return ingress;
    };

    if (useWebhook) {
      const { registerZaloWebhookTarget, handleZaloWebhookRequest } = (
        await import("./monitor.webhook.js")
      ).zaloWebhookRuntime;
      if (!effectiveWebhookUrl || !webhookSecret) {
        throw new Error("Zalo webhookUrl and webhookSecret are required for webhook mode");
      }
      if (!effectiveWebhookUrl.startsWith("https://")) {
        throw new Error("Zalo webhook URL must use HTTPS");
      }
      if (webhookSecret.length < 8 || webhookSecret.length > 256) {
        throw new Error("Zalo webhook secret must be 8-256 characters");
      }

      const path = effectiveWebhookPath;
      if (!path) {
        throw new Error("Zalo webhookPath could not be derived");
      }

      runtime.log?.(
        `[${account.accountId}] Zalo configuring webhook path=${path} target=${describeWebhookTarget(effectiveWebhookUrl)}`,
      );
      const ingress = await startIngress();
      const unregister = registerZaloWebhookTarget(
        {
          account,
          config,
          runtime,
          path,
          secret: webhookSecret,
          acceptWebhook: ingress.accept,
        },
        {
          route: {
            auth: "plugin",
            match: "exact",
            pluginId: "zalo",
            source: "zalo-webhook",
            accountId: account.accountId,
            log: runtime.log,
            throwOnFailure: true,
            handler: withZaloRouteFallback(handleZaloWebhookRequest),
          },
        },
      );
      stopHandlers.push(unregister);
      await setWebhook(
        token,
        { url: effectiveWebhookUrl, secret_token: webhookSecret }, // pragma: allowlist secret
        fetcher,
      );
      statusSink?.(channelReadyPatch());
      cleanupWebhook = async () => {
        runtime.log?.(`[${account.accountId}] Zalo stopping; deleting webhook`);
        try {
          await deleteWebhook(token, fetcher, WEBHOOK_CLEANUP_TIMEOUT_MS);
          runtime.log?.(`[${account.accountId}] Zalo webhook deleted`);
        } catch (err) {
          const detail =
            err instanceof Error && err.name === "AbortError"
              ? `timed out after ${String(WEBHOOK_CLEANUP_TIMEOUT_MS)}ms`
              : formatZaloError(err);
          runtime.error?.(`[${account.accountId}] Zalo webhook delete failed: ${detail}`);
        }
      };
      runtime.log?.(`[${account.accountId}] Zalo webhook registered path=${path}`);
      await waitForAbortSignal(abortSignal);
      return;
    }

    runtime.log?.(`[${account.accountId}] Zalo polling mode: clearing webhook before startup`);
    try {
      const currentWebhookUrl = normalizeOptionalString(
        (await getWebhookInfo(token, fetcher)).result?.url,
      );
      if (!currentWebhookUrl) {
        runtime.log?.(`[${account.accountId}] Zalo polling mode ready (no webhook configured)`);
      } else {
        runtime.log?.(
          `[${account.accountId}] Zalo polling mode disabling existing webhook ${describeWebhookTarget(currentWebhookUrl)}`,
        );
        await deleteWebhook(token, fetcher);
        runtime.log?.(`[${account.accountId}] Zalo polling mode ready (webhook disabled)`);
      }
    } catch (err) {
      if (err instanceof ZaloApiError && err.errorCode === 404) {
        // Some Zalo environments do not expose webhook inspection for polling bots.
        runtime.log?.(
          `[${account.accountId}] Zalo polling mode webhook inspection unavailable; continuing without webhook cleanup`,
        );
      } else {
        runtime.error?.(
          `[${account.accountId}] Zalo polling startup could not clear webhook: ${formatZaloError(err)}`,
        );
      }
    }

    const ingress = await startIngress();
    let lastReceipt = 0;
    const pollTimeout = 30;

    runtime.log?.(
      `[${account.accountId}] Zalo polling loop started timeout=${String(pollTimeout)}s`,
    );

    const poll = async (): Promise<void> => {
      if (abortSignal.aborted) {
        return undefined;
      }

      try {
        const response = await getUpdates(
          token,
          { timeout: pollTimeout, signal: abortSignal },
          fetcher,
        );
        if (abortSignal.aborted) {
          return undefined;
        }
        if (response.ok) {
          statusSink?.(channelReadyPatch());
        }
        if (response.ok && response.result) {
          statusSink?.({ lastInboundAt: Date.now() });
          const update = response.result;
          const isText =
            update.event_name === "message.text.received" ||
            update.event_name === "message.unsupported.received";
          // Stop is only meaningful now; never replay it against a later turn.
          // Dispatch still owns sender and command authorization.
          if (isText && isAbortRequestText(update.message?.text)) {
            await ingress.dispatchDirect(() => processUpdate({ ...processingContext, update }));
          } else if (update.message) {
            // The queue breaks equal receipt times by message ID, not poll order.
            lastReceipt = Math.max(Date.now(), lastReceipt + 1);
            await ingress.accept(JSON.stringify(update), lastReceipt);
          }
        }
      } catch (err) {
        if (err instanceof ZaloApiError && err.isPollingTimeout) {
          // no updates
        } else if (!abortSignal.aborted) {
          const error = formatZaloError(err);
          runtime.error?.(`[${account.accountId}] Zalo polling error: ${error}`);
          statusSink?.({ connected: false, lifecycle: "recovering", lastError: error });
          // Abort-aware backoff; bottom poll reschedule already checks the signal.
          await sleepWithAbort(5000, abortSignal).catch(() => undefined);
        }
      }

      if (!abortSignal.aborted) {
        setImmediate(() => {
          void poll();
        });
      }
    };

    void poll();

    await waitForAbortSignal(abortSignal);
  } catch (err) {
    const error = formatZaloError(err);
    runtime.error?.(`[${account.accountId}] Zalo provider startup failed mode=${mode}: ${error}`);
    // Zalo does not expose a stable structured auth-terminal contract at this boundary yet;
    // keep startup failures recovering until that owner-specific classifier exists.
    statusSink?.({ connected: false, lifecycle: "recovering", lastError: error });
    throw err;
  } finally {
    abortSignal.removeEventListener("abort", stopOnAbort);
    await cleanupWebhook?.();
    stop();
    await stopIngress?.();
    runtime.log?.(`[${account.accountId}] Zalo provider stopped mode=${mode}`);
  }
}
