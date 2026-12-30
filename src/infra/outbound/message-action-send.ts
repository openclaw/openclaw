import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { stripPlainTextToolCallBlocks } from "../../../packages/tool-call-repair/src/index.js";
import { projectPluginMessageDeliveryFact } from "../../agents/embedded-agent-message-delivery.js";
import { resolveAgentIdentity, resolveResponsePrefix } from "../../agents/identity.js";
import { relativePathInsideSandboxRoot } from "../../agents/path-policy.js";
import { resolveManagedMediaRoot } from "../../agents/sandbox-paths.js";
import { DEFAULT_SANDBOX_WORKDIR } from "../../agents/sandbox/constants.js";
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
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { stageOutboundAttachmentFromUrl } from "../../media/outbound-attachment.js";
import { splitMediaOutput } from "../../media/parse-output.js";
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
  type MessageActionInput,
  type MessageActionResult,
  type ResolvedActionContext,
} from "./message-action-contracts.js";
import {
  applyMessageCrossContextMarker,
  executeGatewayAction,
} from "./message-action-execution.js";
import {
  collectAttachmentSources,
  isLocalMessageMediaSource,
  normalizeSandboxMediaSource,
} from "./message-action-params.js";
import { annotateSourceDelivery } from "./message-action-result-acceptance.js";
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
import { ensureOutboundSessionEntry, resolveOutboundSessionRoute } from "./outbound-session.js";
import { mirrorDeliveredSourceReplyToTranscript } from "./source-reply-mirror.js";

const log = createSubsystemLogger("outbound/message-action");
const MESSAGE_ALIASES = ["SendMessage", "content", "text"] as const;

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

function readSendMediaSources(actionParams: Record<string, unknown>) {
  const mediaHint =
    readToolStringParam(actionParams, "media", { trim: false }) ??
    readToolStringParam(actionParams, "mediaUrl", { trim: false }) ??
    readToolStringParam(actionParams, "path", { trim: false }) ??
    readToolStringParam(actionParams, "filePath", { trim: false }) ??
    readToolStringParam(actionParams, "fileUrl", { trim: false }) ??
    readToolStringParam(actionParams, "image", { trim: false });
  return {
    mediaHint,
    mediaUrlHints: readStringArrayParam(actionParams, "mediaUrls") ?? [],
    attachmentSources: collectAttachmentSources(actionParams),
  };
}

export function snapshotSendMediaUrls(actionParams: Record<string, unknown>): string[] | undefined {
  if (
    !["message", ...MESSAGE_ALIASES, "caption"].some((key) =>
      /media:/i.test(readToolStringParam(actionParams, key) ?? ""),
    )
  ) {
    return undefined;
  }
  const { mediaHint, mediaUrlHints, attachmentSources } = readSendMediaSources(actionParams);
  return [
    ...(mediaHint ? [mediaHint] : []),
    ...mediaUrlHints,
    ...attachmentSources.map(({ value }) => value),
  ].filter((source) => !source.trim().startsWith("@"));
}

function stripRedundantMediaDirectives(
  text: string,
  sources: readonly string[],
  mediaUrls: readonly string[],
  { sandboxRoot, sandboxContainerWorkdir }: MessageActionInput,
): string {
  const parsed = splitMediaOutput(text, {
    extractAudioDirectives: false,
    extractMediaDirectives: "exact",
    preserveTrailingWhitespace: true,
  });
  if (!parsed.mediaUrls?.length) {
    return text;
  }
  const explicit = new Set(sources.map(normalizeMediaReferenceForComparison));
  const root = sandboxRoot?.trim();
  for (const url of mediaUrls) {
    explicit.add(normalizeMediaReferenceForComparison(url));
    const relative = root && relativePathInsideSandboxRoot(root, url);
    if (relative) {
      const file = relative.split(path.sep).join("/");
      explicit.add(path.posix.join(sandboxContainerWorkdir ?? DEFAULT_SANDBOX_WORKDIR, file));
      if (!file.includes("\\") && !file.includes(":")) {
        explicit.add(`./${file}`);
        if (!file.startsWith("~")) {
          explicit.add(file);
        }
      }
    }
  }
  return parsed.mediaUrls.every((url) => explicit.has(normalizeMediaReferenceForComparison(url)))
    ? parsed.text
    : text;
}

export async function buildMessagePayload(params: {
  actionParams: Record<string, unknown>;
  input: MessageActionInput;
  originalMediaUrls?: readonly string[];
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
  if (typeof actionParams.message !== "string" || !actionParams.message.trim()) {
    for (const alias of MESSAGE_ALIASES) {
      const value = actionParams[alias];
      if (typeof value === "string" && value.trim()) {
        actionParams.message = stripFormattedReasoningMessage(value);
        console.warn(`[message-tool] normalized alias "${alias}" to "message" for send action`);
        break;
      }
    }
  }
  const { mediaHint, mediaUrlHints, attachmentSources } = readSendMediaSources(actionParams);
  const hasBuffer = Boolean(readToolStringParam(actionParams, "buffer", { trim: false }));
  const hasMediaHint =
    hasBuffer || Boolean(mediaHint) || mediaUrlHints.length > 0 || attachmentSources.length > 0;
  const hasPresentation = hasMessagePresentationBlocks(actionParams.presentation);
  const hasInteractive = hasLegacyInteractiveReplyBlocks(actionParams.interactive);
  const rawLocation = actionParams.location;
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

  const originalMessage = message;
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

  const originalMediaUrls =
    !hasBuffer && mediaEntries.length && /media:/i.test(parsed.text)
      ? (params.originalMediaUrls ?? mediaEntries.map(({ url }) => url))
      : undefined;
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
  if (originalMediaUrls) {
    const cleaned = stripRedundantMediaDirectives(
      message,
      originalMediaUrls,
      mergedMediaUrls,
      input,
    );
    if (cleaned !== message) {
      const empty = !cleaned.trim();
      for (const key of [...MESSAGE_ALIASES, "caption"]) {
        const value = actionParams[key];
        if (value === originalMessage || (empty && typeof value === "string")) {
          actionParams[key] = cleaned;
        }
      }
      message = cleaned;
    }
  }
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
  const spokenText = input.gatewayOwnedDelivery && readToolStringParam(actionParams, "spokenText");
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
    // Only marks speech; the text stays out so history and hooks do not save it.
    ...(spokenText ? { spokenText: "" } : {}),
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

const UNRESOLVED_PREFIX_VAR_PATTERN = /\{[a-zA-Z][a-zA-Z0-9.]*\}/;

export async function executeMessageSend(
  ctx: ResolvedActionContext,
  appendedReplyText?: string,
  originalMediaUrls?: readonly string[],
): Promise<MessageActionResult> {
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
    appendedReplyText,
    originalMediaUrls,
    input,
    channel,
    target: to,
    accountId,
    agentId,
  });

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
    !sendPayload.message.startsWith(responsePrefix) &&
    !sendPayload.message.startsWith(`${responsePrefix.replace(/^[ \t](?=\S)/u, "")} `)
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
  const outboundRoute =
    agentId && !dryRun
      ? await resolveOutboundSessionRoute({
          cfg,
          channel,
          agentId,
          accountId,
          target: to,
          currentSessionKey: input.sourceReplySessionKey,
          ...(input.checkSessionRoute ? { requireExactSession: true } : {}),
          resolvedTarget,
          replyToId: readToolStringParam(params, "replyTo"),
          threadId: resolvedThreadId,
          assertDirectAdapterHandoff: input.assertDirectAdapterHandoff,
        })
      : null;
  await input.checkSessionRoute?.(outboundRoute, accountId ?? undefined);
  if (outboundRoute) {
    params["__sessionKey"] = outboundRoute.sessionKey;
  }
  const sessionRoute = outboundRoute
    ? {
        sessionKey: outboundRoute.sessionKey,
        ...(outboundRoute.threadId !== undefined
          ? { threadId: String(outboundRoute.threadId) }
          : {}),
      }
    : undefined;
  if (agentId) {
    params["__agentId"] = agentId;
  }
  const canonicalReplyToId = readToolStringParam(params, "replyTo");
  const reply =
    initialReply && canonicalReplyToId && canonicalReplyToId !== initialReply.replyToId
      ? { ...initialReply, replyToId: canonicalReplyToId }
      : initialReply;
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
      } catch {}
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
          const workspaceRead =
            localPath &&
            workspaceRoots.some((root) =>
              isPathInside(path.resolve(root), path.resolve(localPath)),
            );
          const turnRead =
            input.requesterOrigin &&
            (localPath ? !resolveManagedMediaRoot(localPath) : isLocalMessageMediaSource(mediaUrl));
          if (!workspaceRead && !turnRead) {
            return mediaUrl;
          }
          const staged = await stageOutboundAttachmentFromUrl(
            mediaUrl,
            maxBytes,
            { mediaAccess },
            sendPayload.forceDocument,
          );
          return staged.path;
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
          ...(sessionRoute ? { sessionRoute } : {}),
          dryRun,
        }),
      });
  if (gatewayPluginAction) {
    return await annotateSourceDelivery(
      withSendNormalization(gatewayPluginAction, sendPayload.normalization),
      ctx,
      reply?.source === "explicit",
    );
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
    ...(send.deliveredPayloads?.length ? { deliveredPayloads: send.deliveredPayloads } : {}),
    toolResult: send.toolResult,
    sendResult: send.sendResult,
    ...(sessionRoute ? { sessionRoute } : {}),
    dryRun,
  };
  const delivery = projectPluginMessageDeliveryFact(send.payload);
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
      log.warn(`Source reply transcript commit failed: ${formatErrorMessage(error)}`);
    }
  }
  return await annotateSourceDelivery(
    withSendNormalization(result, sendPayload.normalization),
    ctx,
    reply?.source === "explicit",
  );
}
