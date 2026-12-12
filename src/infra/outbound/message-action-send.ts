import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { stripPlainTextToolCallBlocks } from "../../../packages/tool-call-repair/src/index.js";
import {
  projectEmbeddedMessageDeliveryFact,
  projectPluginMessageDeliveryFact,
} from "../../agents/embedded-agent-message-delivery.js";
import { resolveAgentIdentity, resolveResponsePrefix } from "../../agents/identity.js";
import { resolveManagedMediaRoot } from "../../agents/sandbox-paths.js";
import { readStringArrayParam, readToolStringParam } from "../../agents/tools/common.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../../auto-reply/reply-payload.js";
import { resolveResponsePrefixTemplate } from "../../auto-reply/reply/response-prefix-template.js";
import { normalizeOutboundLocation } from "../../channels/location.js";
import type { ChannelId, ChannelMessageActionName } from "../../channels/plugins/types.public.js";
import { resolveSessionStorePathCore } from "../../config/sessions.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { TtsAutoMode } from "../../config/types.tts.js";
import {
  hasLegacyInteractiveReplyBlocks,
  hasMessagePresentationBlocks,
  hasReplyPayloadContent,
  normalizeLegacyInteractiveReply,
  normalizeMessagePresentation,
  type ReplyPayloadDelivery,
} from "../../interactive/payload.js";
import type { AssistantDeliveryTtsFacts } from "../../llm/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveOutboundMediaMaxBytes } from "../../media/configured-max-bytes.js";
import { resolveLocalMediaPath } from "../../media/local-media-path.js";
import { resolveOutboundAttachmentFromUrl } from "../../media/outbound-attachment.js";
import { resolveAgentScopedOutboundMediaAccess } from "../../media/read-capability.js";
import { readBooleanParam } from "../../plugin-sdk/boolean-param.js";
import { withChannelReadAuthority } from "../../shared/channel-read-authority.js";
import { readClawHubRecommendations } from "../../shared/clawhub-recommendations.js";
import { dedupeByKey } from "../../shared/dedupe-by-key.js";
import { createLazyRuntimeModule } from "../../shared/lazy-runtime.js";
import { stripUnsupportedCitationControlMarkers } from "../../shared/text/citation-control-markers.js";
import { findCodeRegions, isInsideCode } from "../../shared/text/code-regions.js";
import { stripFormattedReasoningMessage } from "../../shared/text/formatted-reasoning-message.js";
import { shouldAttemptTtsPayload } from "../../tts/tts-config.js";
import { prepareTtsPreferences } from "../../tts/tts-preferences.js";
import { parseInlineDirectives } from "../../utils/directive-tags.js";
import { formatErrorMessage } from "../errors.js";
import { isPathInside } from "../path-guards.js";
import { throwIfAborted } from "./abort.js";
import {
  messageActionRequesterMediaContext,
  resolveMessageActionOutcome,
  type MessageActionInput,
  type MessageActionResult,
  type ResolvedActionContext,
} from "./message-action-contracts.js";
import {
  applyMessageCrossContextMarker,
  executeGatewayAction,
} from "./message-action-execution.js";
import { collectAttachmentSources, normalizeSandboxMediaSource } from "./message-action-params.js";
import {
  annotateSourceDelivery,
  hasAcceptedMessageActionResult,
} from "./message-action-result-acceptance.js";
import {
  applySendLocationToActionParams,
  applySendPayloadPartsToActionParams,
  resolveReplyMediaAttachmentType,
  type SendPayloadParts,
  updateSendPayloadPartsFromReplyPayload,
  withSendNormalization,
} from "./message-action-send-payload.js";
import {
  resolveAndApplyOutboundReplyToId,
  resolveAndApplyOutboundThreadId,
} from "./message-action-threading.js";
import {
  executeSendAction,
  hasCorePresentationDelivery,
  materializeMessagePresentationFallback,
} from "./outbound-send-service.js";
import {
  bindOutboundSessionEntry,
  ensureOutboundSessionEntry,
  resolveOutboundSessionRoute,
} from "./outbound-session.js";
import { mirrorDeliveredSourceReplyToTranscript } from "./source-reply-mirror.js";

const log = createSubsystemLogger("outbound/message-action");

// Keep the TTS runtime lazy so ordinary sends do not pay the provider import cost.
const loadMessageActionTtsRuntime = createLazyRuntimeModule(
  () => import("../../tts/tts.runtime.js"),
);

function appendDistinctReplyText(message: string, addition: string): string {
  const text = addition.trim();
  if (!text || message.includes(text)) {
    return message;
  }
  return message.trim() ? `${message}\n\n${addition}` : addition;
}

export async function buildMessagePayload(params: {
  actionParams: Record<string, unknown>;
  input: MessageActionInput;
  resolvedChannelData?: ReplyPayload["channelData"];
  appendedReplyText?: string;
  channel?: ChannelId;
  target?: string;
  accountId?: string | null;
  agentId?: string;
}): Promise<SendPayloadParts> {
  const { actionParams, input } = params;
  if (actionParams.pin === true && actionParams.delivery == null) {
    actionParams.delivery = { pin: { enabled: true } };
  }
  // Models may emit message body under non-canonical aliases.
  if (typeof actionParams.message !== "string" || !actionParams.message.trim()) {
    for (const alias of ["SendMessage", "content", "text"] as const) {
      const value = actionParams[alias];
      if (typeof value === "string" && value.trim()) {
        actionParams.message = stripFormattedReasoningMessage(value);
        console.warn(`[message-tool] normalized alias "${alias}" to "message" for send action`);
        break;
      }
    }
  }
  const mediaHint =
    readToolStringParam(actionParams, "media", { trim: false }) ??
    readToolStringParam(actionParams, "mediaUrl", { trim: false }) ??
    readToolStringParam(actionParams, "path", { trim: false }) ??
    readToolStringParam(actionParams, "filePath", { trim: false }) ??
    readToolStringParam(actionParams, "fileUrl", { trim: false }) ??
    readToolStringParam(actionParams, "image", { trim: false });
  const mediaUrlHints = readStringArrayParam(actionParams, "mediaUrls") ?? [];
  const attachmentSources = collectAttachmentSources(actionParams);
  const hasBuffer = Boolean(readToolStringParam(actionParams, "buffer", { trim: false }));
  const hasMediaHint =
    hasBuffer || Boolean(mediaHint) || mediaUrlHints.length > 0 || attachmentSources.length > 0;
  const hasPresentation = hasMessagePresentationBlocks(actionParams.presentation);
  const hasInteractive = hasLegacyInteractiveReplyBlocks(actionParams.interactive);
  const rawLocation = actionParams.location;
  // The flat tool schema also carries scheduled-event `location` as a string,
  // and some models pad unused optional slots with blanks. Keep real send locations strict.
  let location =
    typeof rawLocation === "string" && normalizeOptionalString(rawLocation) === undefined
      ? undefined
      : normalizeOutboundLocation(rawLocation);
  const caption = readToolStringParam(actionParams, "caption", { trim: false }) ?? "";
  const voiceText = readToolStringParam(actionParams, "voiceText");
  const voiceProvider = readToolStringParam(actionParams, "voiceProvider");
  const voiceId = readToolStringParam(actionParams, "voiceId");
  const needsText = !(hasMediaHint || hasPresentation || hasInteractive || location || voiceText);
  let message =
    readToolStringParam(actionParams, "message", {
      required: needsText && !params.resolvedChannelData && !params.appendedReplyText,
      allowEmpty: true,
      trim: false,
    }) ?? "";
  if (params.appendedReplyText) {
    message = appendDistinctReplyText(message, caption);
  }
  let codeRegions: ReturnType<typeof findCodeRegions> | undefined;
  message = message.replace(/\\n/g, (match, offset: number) =>
    isInsideCode(offset, (codeRegions ??= findCodeRegions(message))) ? match : "\n",
  );
  if (!message.trim()) {
    message = caption.trim() ? caption : "";
  }

  const parsed = parseInlineDirectives(message, {
    stripAudioTag: true,
    stripReplyTags: true,
  });
  const topLevelFilename = readToolStringParam(actionParams, "filename");
  const topLevelMimeType = readToolStringParam(actionParams, "contentType");
  const attachmentEntries = attachmentSources.map((source) => ({
    url: source.value,
    filename: source.filename,
    mimeType: source.contentType,
    type: resolveReplyMediaAttachmentType(source.attachment.type),
  }));
  const attachmentByUrl = new Map(
    attachmentEntries.map(({ url, ...metadata }) => [normalizeOptionalString(url), metadata]),
  );
  const primaryAttachment = attachmentByUrl.get(normalizeOptionalString(mediaHint));
  const mediaEntries = [
    {
      url: mediaHint,
      ...primaryAttachment,
      filename: topLevelFilename ?? primaryAttachment?.filename,
      mimeType: topLevelMimeType ?? primaryAttachment?.mimeType,
    },
    ...mediaUrlHints.map((url) =>
      Object.assign({ url }, attachmentByUrl.get(normalizeOptionalString(url))),
    ),
    ...attachmentEntries,
  ].flatMap((entry) => {
    const url = normalizeOptionalString(entry.url);
    return url ? [{ ...entry, url }] : [];
  });

  const normalizedMedia = await Promise.all(
    mediaEntries.map(async (entry) => {
      entry.url = await normalizeSandboxMediaSource({
        value: entry.url,
        sandboxRoot: input.sandboxRoot,
        sandboxContainerWorkdir: input.sandboxContainerWorkdir,
      });
      return entry;
    }),
  );
  const preparedMedia = dedupeByKey(normalizedMedia, (entry) => entry.url);
  const mergedMediaUrls = preparedMedia.map((entry) => entry.url);
  const mediaAttachments = preparedMedia.map((entry) =>
    Object.assign(
      { path: entry.url },
      entry.type ? { type: entry.type } : {},
      entry.filename ? { name: entry.filename } : {},
      entry.mimeType ? { mimeType: entry.mimeType } : {},
    ),
  );

  message = stripPlainTextToolCallBlocks(stripUnsupportedCitationControlMarkers(parsed.text), {
    resolveProtectedRanges: findCodeRegions,
  });
  // Append verified text after processing authored directives, never as another directive.
  if (params.appendedReplyText) {
    message = appendDistinctReplyText(message, params.appendedReplyText);
  }
  const updateActionMessage = () => {
    if (message || !hasPresentation) {
      actionParams.message = message;
    } else {
      delete actionParams.message;
    }
  };
  updateActionMessage();
  if (!actionParams.replyTo && parsed.replyToId) {
    actionParams.replyTo = parsed.replyToId;
  }
  if (!actionParams.media) {
    actionParams.media = mergedMediaUrls[0] || undefined;
  }
  actionParams.mediaUrls = mergedMediaUrls.length > 0 ? [...mergedMediaUrls] : undefined;

  const hasLocationConflict = Boolean(
    location &&
    (message.trim() ||
      voiceText ||
      hasBuffer ||
      mergedMediaUrls.length > 0 ||
      hasPresentation ||
      hasInteractive ||
      readClawHubRecommendations(params.resolvedChannelData).length > 0),
  );
  const normalization =
    hasLocationConflict && input.actionOrigin === "message-tool"
      ? {
          locationOmitted: true as const,
          notice:
            "Content sent; location omitted because locations must be sent separately. Do not retry this send. Send a standalone location only if the user explicitly requested it.",
        }
      : undefined;
  if (hasLocationConflict && !normalization) {
    throw new Error("Location sends cannot be combined with message text or media.");
  }
  if (normalization) {
    location = undefined;
  }
  applySendLocationToActionParams(actionParams, location);

  if (params.channel && params.target) {
    const { channel, target } = params;
    message = await withChannelReadAuthority(
      input.messageActionAuthorization?.scheduled ? input.assertDirectAdapterHandoff : undefined,
      () =>
        applyMessageCrossContextMarker({
          cfg: input.cfg,
          channel,
          action: "send",
          target,
          toolContext: input.toolContext,
          accountId: params.accountId,
          agentId: params.agentId,
          args: actionParams,
          message,
          preferPresentation: true,
        }),
    );
  }

  const mediaUrl = readToolStringParam(actionParams, "media", { trim: false });
  if (
    !voiceText &&
    !hasReplyPayloadContent({
      text: message,
      mediaUrl,
      mediaUrls: mergedMediaUrls,
      presentation: actionParams.presentation,
      interactive: actionParams.interactive,
      location,
      channelData: params.resolvedChannelData,
    })
  ) {
    throw new Error("send requires text or media or location");
  }
  updateActionMessage();
  const gifPlayback = readBooleanParam(actionParams, "gifPlayback") ?? false;
  const forceDocument =
    readBooleanParam(actionParams, "forceDocument") ??
    readBooleanParam(actionParams, "asDocument") ??
    false;
  const asVoice =
    readBooleanParam(actionParams, "asVoice") ??
    readBooleanParam(actionParams, "audioAsVoice") ??
    parsed.audioAsVoice;
  const asVideoNote = readBooleanParam(actionParams, "asVideoNote") ?? false;
  const bestEffort = readBooleanParam(actionParams, "bestEffort");
  const silent = readBooleanParam(actionParams, "silent");
  const mirrorMediaUrls =
    mergedMediaUrls.length > 0 ? mergedMediaUrls : mediaUrl ? [mediaUrl] : undefined;
  const rawDelivery = actionParams.delivery;
  const delivery =
    rawDelivery && typeof rawDelivery === "object" && !Array.isArray(rawDelivery)
      ? (rawDelivery as ReplyPayloadDelivery)
      : undefined;
  const channelData = params.resolvedChannelData ?? asOptionalRecord(actionParams.channelData);
  const presentation = normalizeMessagePresentation(actionParams.presentation);
  const interactive = normalizeLegacyInteractiveReply(actionParams.interactive);
  const payload: ReplyPayload = {
    text: message,
    ...(mediaUrl ? { mediaUrl } : {}),
    ...(mergedMediaUrls.length ? { mediaUrls: mergedMediaUrls } : {}),
    ...(mediaAttachments.some((attachment) => Object.keys(attachment).length > 1)
      ? { attachments: mediaAttachments }
      : {}),
    ...(asVoice ? { audioAsVoice: true } : {}),
    ...(asVideoNote ? { videoAsNote: true } : {}),
    ...(location ? { location } : {}),
    ...(presentation ? { presentation } : {}),
    ...(interactive ? { interactive } : {}),
    ...(delivery ? { delivery } : {}),
    ...(channelData ? { channelData } : {}),
  };
  const ttsFacts: AssistantDeliveryTtsFacts | undefined =
    voiceText || voiceProvider || voiceId
      ? {
          tagged: true as const,
          ...(voiceText ? { text: voiceText } : {}),
          ...(voiceProvider || voiceId
            ? {
                directives: [
                  {
                    ...(voiceProvider ? { provider: voiceProvider.toLowerCase() } : {}),
                    values: voiceId ? { voiceid: voiceId } : {},
                  },
                ],
              }
            : {}),
        }
      : undefined;
  return {
    message,
    payload: ttsFacts
      ? setReplyPayloadMetadata(payload, { tts: ttsFacts, ttsExplicit: true })
      : payload,
    ...(mediaUrl ? { mediaUrl } : {}),
    ...(mirrorMediaUrls ? { mediaUrls: mirrorMediaUrls } : {}),
    asVoice,
    gifPlayback,
    forceDocument,
    ...(bestEffort !== undefined ? { bestEffort } : {}),
    ...(silent !== undefined ? { silent } : {}),
    ...(normalization ? { normalization } : {}),
  };
}

// Detects leftover `{variable}` placeholders after prefix interpolation. Non-global so
// `.test()` stays stateless; mirrors the variable shape in response-prefix-template.ts.
const UNRESOLVED_PREFIX_VAR_PATTERN = /\{[a-zA-Z][a-zA-Z0-9.]*\}/;

export async function executeMessageSend(ctx: ResolvedActionContext): Promise<MessageActionResult> {
  const {
    cfg,
    params,
    channel,
    channelPlugin,
    accountId,
    dryRun,
    gateway,
    input,
    agentId,
    resolvedTarget,
    abortSignal,
  } = ctx;
  throwIfAborted(abortSignal);
  const action: ChannelMessageActionName = "send";
  const to = readToolStringParam(params, "to", { required: true });
  let sendPayload = await buildMessagePayload({
    actionParams: params,
    input,
    channel,
    target: to,
    accountId,
    agentId,
  });

  // `message(action=send)` crosses into other conversations, so mirror the direct-reply
  // egress and prepend messages.responsePrefix here too; otherwise the disambiguation
  // prefix is silently dropped on tool sends while replies keep it. Interpolate the
  // template like normalize-reply.ts so identity tokens render. model/provider/thinking
  // tokens come from the calling run's model selection; callers without one (CLI, Gateway
  // RPC) leave them unresolved, and we skip prefixing instead of leaking a literal `{model}`.
  // The startsWith guard matches normalize-reply.ts and keeps re-runs idempotent.
  const responsePrefix = resolveResponsePrefixTemplate(
    resolveResponsePrefix(cfg, agentId ?? "", {
      channel,
      accountId: accountId ?? undefined,
    }),
    {
      ...input.responsePrefixContext,
      identityName: normalizeOptionalString(resolveAgentIdentity(cfg, agentId ?? "")?.name),
    },
  );
  const prefixHasUnresolvedVar =
    responsePrefix !== undefined && UNRESOLVED_PREFIX_VAR_PATTERN.test(responsePrefix);
  if (
    responsePrefix &&
    !prefixHasUnresolvedVar &&
    sendPayload.message &&
    !sendPayload.message.startsWith(responsePrefix)
  ) {
    const prefixedMessage = `${responsePrefix} ${sendPayload.message}`;
    sendPayload = {
      ...sendPayload,
      message: prefixedMessage,
      payload: copyReplyPayloadMetadata(sendPayload.payload, {
        ...sendPayload.payload,
        text: prefixedMessage,
      }),
    };
    applySendPayloadPartsToActionParams(params, sendPayload);
  }

  const initialReply = resolveAndApplyOutboundReplyToId(params, {
    channel,
    toolContext: input.toolContext,
    matchesToolContextTarget: channelPlugin.threading?.matchesToolContextTarget,
  });
  const resolvedThreadId = resolveAndApplyOutboundThreadId(params, {
    cfg,
    to,
    accountId,
    toolContext: input.toolContext,
    resolveAutoThreadId: channelPlugin.threading?.resolveAutoThreadId,
    resolveReplyTransport: channelPlugin.threading?.resolveReplyTransport,
    replyToIsExplicit: initialReply?.source === "explicit",
  });
  // Route resolution is read-only; persist only after the send succeeds so a
  // failed probe cannot rebind the main session's delivery route.
  const outboundRoute =
    agentId && !dryRun
      ? await resolveOutboundSessionRoute({
          cfg,
          channel,
          agentId,
          accountId,
          target: to,
          currentSessionKey: input.sourceReplySessionKey,
          resolvedTarget,
          replyToId: readToolStringParam(params, "replyTo"),
          threadId: resolvedThreadId,
          assertDirectAdapterHandoff: input.assertDirectAdapterHandoff,
        })
      : null;
  if (outboundRoute) {
    params["__sessionKey"] = outboundRoute.sessionKey;
  }
  if (agentId) {
    params["__agentId"] = agentId;
  }
  const canonicalReplyToId = readToolStringParam(params, "replyTo");
  const explicitTopLevel = params.topLevel === true || params.threadId === null;
  const recordSessionOpening = async (result: MessageActionResult) => {
    const record = input.messageActionAuthorization?.recordSessionOpeningDelivery;
    if (
      !record ||
      !resolveMessageActionOutcome(result).ok ||
      !hasAcceptedMessageActionResult(result)
    ) {
      return;
    }
    try {
      if (explicitTopLevel && !resolvedThreadId) {
        const messageId = projectEmbeddedMessageDeliveryFact(
          result,
          true,
        )?.primaryPlatformMessageId;
        if (!messageId || !outboundRoute || !agentId) {
          return;
        }
        const rootRoute = await resolveOutboundSessionRoute({
          cfg,
          channel,
          agentId,
          accountId,
          target: to,
          currentSessionKey: input.sourceReplySessionKey,
          resolvedTarget,
          threadId: messageId,
          assertDirectAdapterHandoff: input.assertDirectAdapterHandoff,
        });
        if (!rootRoute) {
          return;
        }
        const rootEntry = await bindOutboundSessionEntry({
          cfg,
          channel,
          accountId,
          route: rootRoute,
          sourceSessionKey: input.sourceReplySessionKey,
        });
        record({
          kind: "root",
          channel,
          accountId: accountId ?? "",
          conversationSessionKey: rootRoute.baseSessionKey,
          messageId,
          parentSessionKey: rootRoute.sessionKey,
          parentSessionId: rootEntry.sessionId,
          title:
            result.kind === "send"
              ? (result.deliveredText ?? sendPayload.message)
              : sendPayload.message,
        });
        return;
      }
      if (resolvedThreadId && outboundRoute) {
        record({
          kind: "reply",
          channel,
          accountId: accountId ?? "",
          conversationSessionKey: outboundRoute.baseSessionKey,
          threadId: resolvedThreadId,
        });
      }
    } catch (error) {
      // The platform send is already accepted. Keep it and let sessions_create
      // report that the exact opener receipt is unavailable instead of resending.
      log.warn(`Session opener receipt unavailable: ${formatErrorMessage(error)}`);
    }
  };
  const reply =
    initialReply && canonicalReplyToId && canonicalReplyToId !== initialReply.replyToId
      ? { ...initialReply, replyToId: canonicalReplyToId }
      : initialReply;
  // Durable route/session persistence commits only on send success. A failed
  // probe (missing channel credentials above all) must not rebind the folded
  // main session's delivery route or mint a conversation identity. Once-only:
  // multi-payload sends report several platform results for one route.
  let outboundRoutePersisted = false;
  const commitOutboundSessionRoute = async () => {
    if (outboundRoutePersisted || !outboundRoute) {
      return;
    }
    outboundRoutePersisted = true;
    await ensureOutboundSessionEntry({
      cfg,
      channel,
      accountId,
      route: outboundRoute,
      sourceSessionKey: input.sourceReplySessionKey,
    });
  };
  throwIfAborted(abortSignal);

  let ttsPayload = sendPayload.payload;
  if (!dryRun) {
    const sessionKey = input.sourceReplySessionKey?.trim();
    let ttsAuto: TtsAutoMode | undefined;
    if (sessionKey) {
      try {
        const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId });
        ttsAuto = (await readSessionEntryReadOnlyInWorker({ agentId, sessionKey, storePath }))
          ?.ttsAuto;
      } catch {
        // Missing or unreadable session stores should not block message delivery.
      }
    }
    const explicitTts = getReplyPayloadMetadata(ttsPayload)?.ttsExplicit === true;
    const preparedTtsPreferences = await prepareTtsPreferences();
    if (
      explicitTts ||
      (await shouldAttemptTtsPayload({
        cfg,
        preparedTtsPreferences,
        ttsAuto,
        agentId,
        channelId: channel,
        accountId: accountId ?? undefined,
      }))
    ) {
      const { maybeApplyTtsToPayload } = await loadMessageActionTtsRuntime();
      ttsPayload = await maybeApplyTtsToPayload({
        payload: ttsPayload,
        preparedTtsPreferences,
        cfg,
        channel,
        kind: "final",
        inboundAudio: input.inboundAudio,
        ttsAuto,
        agentId,
        accountId: accountId ?? undefined,
      });
    }
  }
  if (ttsPayload !== sendPayload.payload) {
    sendPayload = updateSendPayloadPartsFromReplyPayload(sendPayload, ttsPayload);
    applySendPayloadPartsToActionParams(params, sendPayload);
  }
  delete params.voiceText;
  delete params.voiceProvider;
  delete params.voiceId;
  throwIfAborted(abortSignal);
  // Send payload construction performs the final media-list normalization, so
  // bind access to those canonical sources instead of the earlier action hints.
  const mediaAccess =
    input.mediaAccess ??
    resolveAgentScopedOutboundMediaAccess({
      cfg,
      agentId,
      mediaSources: sendPayload.mediaUrls,
      ...messageActionRequesterMediaContext(input),
      messageProvider: input.sessionKey ? undefined : channel,
      accountId: input.sessionKey ? (input.requesterAccountId ?? accountId) : accountId,
    });

  // Required queue persistence is itself an ownership decision: neither the
  // remote gateway action nor a provider-native action may bypass core queueing.
  const requiresCoreDelivery =
    input.forceCoreDelivery === true || input.requireQueuePersistence === true;
  const usesGatewayAction =
    !requiresCoreDelivery &&
    Boolean(gateway) &&
    (channelPlugin.actions?.resolveExecutionMode?.({ action, args: params }) === "gateway" ||
      channelPlugin.outbound?.deliveryMode === "gateway");
  if (usesGatewayAction && !dryRun) {
    let stagedPayload = sendPayload.payload;
    const mediaUrls = sendPayload.mediaUrls;
    const workspaceRoots = input.workspaceMediaAccess?.localRoots ?? [];
    if (mediaUrls?.length && (workspaceRoots.length > 0 || input.requesterOrigin)) {
      const maxBytes = resolveOutboundMediaMaxBytes({ cfg, channel, accountId });
      const stagedMediaUrls = await Promise.all(
        mediaUrls.map(async (mediaUrl) => {
          const localPath = resolveLocalMediaPath(mediaUrl);
          // The Gateway sees only the session key, so a turn's room policy is applied here.
          const staged =
            localPath &&
            (workspaceRoots.some((root) =>
              isPathInside(path.resolve(root), path.resolve(localPath)),
            ) ||
              (input.requesterOrigin && !resolveManagedMediaRoot(localPath)));
          if (!staged) {
            return mediaUrl;
          }
          return (await resolveOutboundAttachmentFromUrl(mediaUrl, maxBytes, { mediaAccess })).path;
        }),
      );
      if (!stagedMediaUrls.every((mediaUrl, index) => mediaUrl === mediaUrls[index])) {
        const stagedAttachments = stagedPayload.attachments?.map((attachment, index) => {
          const { url: _url, mediaUrl: _mediaUrl, filePath: _filePath, ...metadata } = attachment;
          return { ...metadata, path: stagedMediaUrls[index] };
        });
        stagedPayload = {
          ...stagedPayload,
          mediaUrl: stagedMediaUrls[0],
          mediaUrls: stagedMediaUrls,
          ...(stagedAttachments ? { attachments: stagedAttachments } : {}),
        };
      }
    }
    sendPayload = updateSendPayloadPartsFromReplyPayload(sendPayload, stagedPayload);
    applySendPayloadPartsToActionParams(params, sendPayload);
  }

  // Gateway action ownership wins even when this process has a render-capable
  // outbound adapter; credentials and account selection may exist only remotely.
  const gatewayPluginAction = requiresCoreDelivery
    ? null
    : await executeGatewayAction(ctx, {
        action,
        reply,
        result: (payload) => ({
          kind: "send",
          channel,
          action,
          to,
          accountId: accountId ?? undefined,
          handledBy: "plugin",
          payload,
          dryRun,
        }),
      });
  if (gatewayPluginAction) {
    // The Gateway commits the route and transcript together. Repeating the route
    // write here opens a second process-local owner behind its resident session.
    const normalized = withSendNormalization(gatewayPluginAction, sendPayload.normalization);
    await recordSessionOpening(normalized);
    return await annotateSourceDelivery(normalized, ctx, reply?.source === "explicit");
  }

  const useCorePresentationDelivery = Boolean(
    sendPayload.payload.presentation && hasCorePresentationDelivery(channelPlugin.outbound),
  );
  if (sendPayload.payload.presentation && !useCorePresentationDelivery) {
    const fallbackMessage = materializeMessagePresentationFallback({
      payload: sendPayload.payload,
      text: sendPayload.message,
    });
    sendPayload = {
      ...sendPayload,
      message: fallbackMessage,
      payload: { ...sendPayload.payload, text: fallbackMessage },
    };
    applySendPayloadPartsToActionParams(params, sendPayload);
  }

  const send = await executeSendAction({
    ctx: {
      ...ctx,
      mediaAccess,
      conversationType: outboundRoute?.chatType,
      // Model-authored sends get the failure back and resend it themselves; every
      // other caller only reports the error, so recovery keeps its replay right.
      deliveryRetryOwner: input.actionOrigin === "message-tool" ? "caller" : undefined,
      onSendAccepted: commitOutboundSessionRoute,
      transcriptRoute: outboundRoute ?? undefined,
      silent: sendPayload.silent ?? undefined,
    },
    to,
    message: sendPayload.message,
    payload: sendPayload.payload,
    mediaUrl: sendPayload.mediaUrl,
    mediaUrls: sendPayload.mediaUrls,
    buffer: readToolStringParam(params, "buffer", { trim: false }) ?? undefined,
    filename: readToolStringParam(params, "filename") ?? undefined,
    contentType: readToolStringParam(params, "contentType") ?? undefined,
    asVoice: sendPayload.asVoice,
    gifPlayback: sendPayload.gifPlayback,
    forceDocument: sendPayload.forceDocument,
    bestEffort: sendPayload.bestEffort,
    reply,
    threadId: resolvedThreadId ?? undefined,
  });

  // Local plugin acceptance commits through onSendAccepted. Gateway-relayed core
  // sends may return no identified platform result locally; their successful
  // return still commits the route unless the payload proves non-delivery.
  if (send.handledBy === "core") {
    const coreDeliveryStatus = send.sendResult?.deliveryStatus;
    const deliveryFact = projectPluginMessageDeliveryFact(send.payload);
    if (
      coreDeliveryStatus !== "failed" &&
      coreDeliveryStatus !== "suppressed" &&
      (!deliveryFact || deliveryFact.status === "settled")
    ) {
      await commitOutboundSessionRoute();
    }
  }

  const result: Extract<MessageActionResult, { kind: "send" }> = {
    kind: "send",
    channel,
    action,
    to,
    accountId: accountId ?? undefined,
    handledBy: send.handledBy,
    payload: send.payload,
    ...(send.deliveredText ? { deliveredText: send.deliveredText } : {}),
    toolResult: send.toolResult,
    sendResult: send.sendResult,
    dryRun,
  };
  const delivery = projectPluginMessageDeliveryFact(send.payload);
  // Both local plugin actions and prepared core sends reach this settlement.
  // Gateway-owned calls already mirror at their RPC boundary. Use the delivered
  // payload, not tool arguments that may predate adapter preparation or hooks.
  if (
    !dryRun &&
    !input.gatewayOwnedDelivery &&
    send.deliveredPayloads?.length &&
    delivery?.status === "settled" &&
    !delivery.partialDelivery
  ) {
    try {
      await mirrorDeliveredSourceReplyToTranscript({
        action,
        channel,
        actionParams: params,
        cfg,
        accountId,
        agentId,
        currentAccountId: input.messageActionAuthorization?.requesterAccountId,
        sessionKey: input.sourceReplySessionKey,
        sessionId: input.sessionId,
        toolContext: input.messageActionAuthorization?.toolContext,
        idempotencyKey: ctx.idempotencyKey,
        sourceReplyFinal: input.sourceReplyFinal,
        toolCallId: input.sourceReplyToolCallId,
        deliveredPayload: send.payload,
        deliveredPayloads: send.deliveredPayloads,
        mediaAccess,
        abortSignal: ctx.abortSignal,
        replyToIsExplicit: reply?.source === "explicit",
        runId: input.runId,
      });
    } catch (error) {
      // Delivery is already committed; a transcript failure must not resend it.
      log.warn(`Source reply transcript commit failed: ${formatErrorMessage(error)}`);
    }
  }
  const normalized = withSendNormalization(result, sendPayload.normalization);
  await recordSessionOpening(normalized);
  return await annotateSourceDelivery(normalized, ctx, reply?.source === "explicit");
}
