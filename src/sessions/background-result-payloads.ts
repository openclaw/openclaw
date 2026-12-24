import { mediaKindFromMime } from "@openclaw/media-core/constants";
import { isAudioFileName, mimeTypeFromFilePath } from "@openclaw/media-core/mime";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { copyReplyPayloadMetadata, type ReplyPayload } from "../auto-reply/reply-payload.js";
import { resolveMirroredTranscriptText } from "../config/sessions/transcript-mirror.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  attachManagedOutgoingMediaToMessage,
  removeManagedOutgoingMediaBlocks,
} from "../gateway/managed-image-attachments.js";
import {
  buildAssistantReplyContent,
  hasAssistantDisplayMediaContent,
  hasManagedOutgoingAssistantContent,
} from "../gateway/server-methods/chat-assistant-content.js";
import {
  captureWebchatReplyMediaScope,
  prepareWebchatReplyMediaForDisplay,
} from "../gateway/server-methods/chat-reply-media.js";
import {
  createStructuredOutboundPayloadPlan,
  projectOutboundPayloadPlanForMirror,
  resolveOutboundPayloadMirrorText,
} from "../infra/outbound/payloads.js";
import { collectReplyMediaEntries } from "../infra/outbound/reply-media-entries.js";
import { hasReplyChannelData } from "../interactive/payload.js";
import { logWarn } from "../logger.js";
import { resolveLocalMediaPath } from "../media/local-media-path.js";
import { readAssistantDisplayContent } from "../shared/assistant-display-content.js";
import {
  commitBackgroundResultToSession,
  type BackgroundSessionResultProvenance,
} from "./background-session-result.js";

export type BackgroundPayloadsCommit =
  | { ok: true; skipped?: boolean; diagnostics?: string }
  | { ok: false; reason: string };

export type WebchatReplyDelivery = Pick<
  Parameters<typeof captureWebchatReplyMediaScope>[0],
  "accountId" | "sessionLoadOptions"
> & {
  requesterContext: NonNullable<
    Parameters<typeof captureWebchatReplyMediaScope>[0]["requesterContext"]
  >;
  storePath?: string;
  prepareSpeech?: (payload: ReplyPayload) => Promise<ReplyPayload>;
};

export type BackgroundPayloadsCommitParams = {
  webchatReply?: WebchatReplyDelivery;
  agentId: string;
  sessionKey: string;
  expectedSession?: Parameters<typeof commitBackgroundResultToSession>[0]["expectedSession"];
  usage?: Parameters<typeof commitBackgroundResultToSession>[0]["usage"];
  payloads: readonly ReplyPayload[];
  idempotencyKey: string;
  provenance?: BackgroundSessionResultProvenance;
  displayOnly?: true;
  config: OpenClawConfig;
  signal?: AbortSignal;
  assertCurrent?: () => void;
};

export async function commitBackgroundPayloadsToSession(
  params: BackgroundPayloadsCommitParams,
): Promise<BackgroundPayloadsCommit> {
  const payloads = params.payloads.map(toTranscriptPayload);
  const mirror = projectOutboundPayloadPlanForMirror(createStructuredOutboundPayloadPlan(payloads));
  const text = resolveMirroredTranscriptText(mirror);
  if (!text) {
    return payloads.some((payload) => hasReplyChannelData(payload.channelData))
      ? { ok: true, skipped: true, diagnostics: "native-only payload not added to conversation" }
      : { ok: false, reason: "background result has no visible payload" };
  }
  const { webchatReply } = params;
  const displayPayloads = webchatReply?.prepareSpeech
    ? await Promise.all(params.payloads.map(webchatReply.prepareSpeech))
    : webchatReply
      ? params.payloads
      : payloads;
  let preparedContent: Record<string, unknown>[] | undefined;
  let appended = false;
  try {
    return await commitBackgroundResultToSession({
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      expectedSession: params.expectedSession,
      usage: params.usage,
      text,
      prepareDisplayContent: async () => {
        preparedContent = await buildResultDisplayContent({
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          config: params.config,
          webchatReply,
          payloads: displayPayloads,
          signal: params.signal,
          assertCurrent: params.assertCurrent,
        });
        return hasAssistantDisplayMediaContent(preparedContent) ? preparedContent : undefined;
      },
      idempotencyKey: params.idempotencyKey,
      provenance: params.provenance,
      displayOnly: params.displayOnly,
      config: params.config,
      signal: params.signal,
      assertCurrent: params.assertCurrent,
      onMessageCommitted: (result, acceptCompletion) => {
        appended = result.appended;
        const blocks = readAssistantDisplayContent(result.message);
        if (hasManagedOutgoingAssistantContent(blocks)) {
          acceptCompletion(async () => {
            if (
              !(await attachManagedOutgoingMediaToMessage({ messageId: result.messageId, blocks }))
            ) {
              throw new Error("Result media ownership could not be persisted");
            }
          });
        }
      },
    });
  } finally {
    if (!appended && preparedContent) {
      await removeManagedOutgoingMediaBlocks({ blocks: preparedContent, messageId: null });
    }
  }
}

function toTranscriptPayload(payload: ReplyPayload): ReplyPayload {
  const spokenText = normalizeOptionalString(payload.spokenText);
  if (!spokenText) {
    return payload;
  }
  return copyReplyPayloadMetadata(payload, {
    ...payload,
    text: spokenText,
    spokenText: undefined,
    audioAsVoice: undefined,
    mediaUrl: undefined,
    mediaUrls: [payload.mediaUrl, ...(payload.mediaUrls ?? [])].filter(
      (url): url is string => Boolean(url) && !isAudioFileName(url),
    ),
  });
}

async function buildResultDisplayContent(params: {
  webchatReply?: WebchatReplyDelivery;
  agentId: string;
  sessionKey: string;
  config: OpenClawConfig;
  payloads: readonly ReplyPayload[];
  signal?: AbortSignal;
  assertCurrent?: () => void;
}): Promise<Record<string, unknown>[]> {
  const documentReferences = new Map<string, Record<string, unknown>>();
  const displayPayloads = params.payloads.map((payload) => {
    if (params.webchatReply) {
      return payload;
    }
    const documentNames: string[] = [];
    const media = collectReplyMediaEntries(payload).filter(({ url, attachment }) => {
      const mimeType = attachment?.mimeType ?? mimeTypeFromFilePath(url);
      const kind = mediaKindFromMime(mimeType);
      const trusted = attachment?.trustedLocalMedia ?? payload.trustedLocalMedia === true;
      const local = resolveLocalMediaPath(url) !== undefined;
      const reference =
        kind === "document" || ((kind === "audio" || kind === "video") && !trusted && local);
      if (payload.sensitiveMedia === true || !reference) {
        return true;
      }
      if (!documentReferences.has(url)) {
        documentNames.push(attachment?.name || url);
        documentReferences.set(url, {
          type: "attachment",
          attachment: {
            kind,
            label: resolveMirroredTranscriptText({ mediaUrls: [attachment?.name || url] }),
            mimeType,
          },
        });
      }
      return false;
    });
    const payloadText = resolveOutboundPayloadMirrorText(payload);
    return copyReplyPayloadMetadata(payload, {
      ...payload,
      text: documentNames.length
        ? (resolveMirroredTranscriptText({ text: payloadText, mediaUrls: documentNames }) ??
          undefined)
        : payloadText,
      mediaUrl: undefined,
      mediaUrls: media.map(({ url }) => url),
      attachments: media.map(({ attachment }) => attachment ?? {}),
    });
  });
  if (!displayPayloads.some((payload) => collectReplyMediaEntries(payload).length > 0)) {
    const { assistantContent } = await buildAssistantReplyContent({
      sessionKey: params.sessionKey,
      agentId: params.agentId,
      payloads: displayPayloads,
      includeSensitiveMedia: false,
    });
    return [...(assistantContent ?? []), ...documentReferences.values()];
  }
  const scope = await captureWebchatReplyMediaScope({
    cfg: params.config,
    requesterContext: params.webchatReply?.requesterContext,
    sessionLoadOptions: params.webchatReply?.sessionLoadOptions,
    accountId: params.webchatReply?.accountId,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    assertCurrent: params.assertCurrent,
  });
  try {
    const { assistantContent, persistedAssistantContent } =
      await prepareWebchatReplyMediaForDisplay({
        storePath: params.webchatReply?.storePath,
        scope,
        inputs: displayPayloads.map((payload) => ({ kind: "raw", payload })),
        abortSignal: params.signal,
        includeSensitiveMedia: false,
        logGateway: { warn: (message) => logWarn(message) },
      });
    if (params.webchatReply) {
      return persistedAssistantContent ?? [];
    }
    return [...(assistantContent ?? []), ...documentReferences.values()];
  } finally {
    scope.release();
  }
}
