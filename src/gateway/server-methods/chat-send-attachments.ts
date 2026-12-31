import { performance } from "node:perf_hooks";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { clearAgentRunContext } from "../../infra/agent-run-registry.js";
import { measureDiagnosticsTimelineSpan } from "../../infra/diagnostics-timeline.js";
import {
  asOrdinaryAudioUpload,
  isRecordedAudioFact,
  readPersistedMediaFacts,
  type MediaFact,
} from "../../media/media-facts.js";
import { retainsUserTurnTranscriptMedia } from "../../sessions/user-turn-transcript-media.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { DEVICE_FOLDER_ATTACHMENTS_UNSUPPORTED } from "../../worker/node-workspace-protocol.js";
import { chatVideoUploadLimit, resolveChatAttachmentMaxBytes } from "../chat-attachment-policy.js";
import {
  discardPreparedInboundMedia,
  MediaOffloadError,
  type OffloadedRef,
  logAttachmentFailure,
  parseMessageWithAttachments,
  stripAttachmentMarkers,
} from "../chat-attachments.js";
import { readQueuedChatInputAdmission } from "../queued-chat-input-admission.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { resolveGatewayModelSupportsImages } from "../session-utils.js";
import { recordingAdmissionError } from "./attachment-normalize.js";
import { resolveExplicitOriginBindingTargets } from "./chat-origin-routing.js";
import type { AdmittedChatSend } from "./chat-send-admission.js";
import type { NormalizedChatSendRequest } from "./chat-send-request.js";
import type { PreparedChatSendSession } from "./chat-send-session.js";
import { roundedChatSendTimingMs } from "./chat-server-timing.js";
import { prepareSessionModelsList } from "./models-list-session.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export async function prepareChatSendAttachments(params: {
  client?: GatewayRequestHandlerOptions["client"];
  request: NormalizedChatSendRequest;
  session: PreparedChatSendSession;
  admission: AdmittedChatSend;
  respond: GatewayRequestHandlerOptions["respond"];
  context: GatewayRequestHandlerOptions["context"];
}) {
  const { request, session, admission, respond, context } = params;
  const { inboundMessage, normalizedAttachments, explicitOrigin } = request;
  const { cfg, agentId, resolvedSessionModel, clientRunId } = session;
  const {
    activeRunAbort,
    chatSendTraceAttributes,
    cleanupAdmittedRun,
    finishAbortedChatSend,
    lifecycleGeneration,
  } = admission;
  const assertInputCurrent = () => {
    activeRunAbort.controller.signal.throwIfAborted();
    admission.assertWorkAdmissionCurrent();
    admission.assertClientUploadAllowed?.();
  };
  let releaseImageUpload: (() => Promise<void>) | undefined;
  let parsedMessage = inboundMessage;
  let parsedImages: Awaited<ReturnType<typeof parseMessageWithAttachments>>["images"] = [];
  let imageOrder: Awaited<ReturnType<typeof parseMessageWithAttachments>>["imageOrder"] = [];
  let offloadedRefs: OffloadedRef[] = [];
  let mediaPathOffloads: MediaFact[] = [];
  let recordingRevision: string | undefined;
  let explicitOriginTargetsPlugin = false;
  let prepareAttachmentsMs: number | undefined;

  try {
    const explicitOriginTargets = await resolveExplicitOriginBindingTargets(explicitOrigin);
    assertInputCurrent();
    explicitOriginTargetsPlugin = explicitOriginTargets.plugin;
    const recoveredInput = readQueuedChatInputAdmission(clientRunId);
    if (recoveredInput) {
      mediaPathOffloads = readPersistedMediaFacts(recoveredInput.target.message) ?? [];
    }

    const revisions = normalizedAttachments.flatMap((item) =>
      item.type === "native-audio" ? [item.recordingRevision] : [],
    );
    const hasRecording = revisions.length > 0 || mediaPathOffloads.some(isRecordedAudioFact);
    if (recoveredInput && hasRecording) {
      revisions.push(
        recoveredInput.target.message["__openclaw"]?.chatSendRuntime?.recordingRevision,
      );
    }
    const recordingError = recordingAdmissionError(cfg, hasRecording);
    if (recordingError) {
      throw new Error(recordingError);
    }
    if (request.turnKind === "btw" && hasRecording) {
      throw new Error(
        "Side questions cannot send recordings. Send the recording in the main chat instead.",
      );
    }
    const sessionEntry =
      admission.initialSessionEntry ?? admission.admittedSessionEntry ?? session.entry;
    const agentTarget =
      !admission.remotePlacement &&
      request.turnKind !== "btw" &&
      !explicitOriginTargets.acp &&
      !explicitOriginTargetsPlugin &&
      !resolvedSessionModel?.unsupportedChat &&
      Boolean(resolvedSessionModel?.model);
    const readAudioSupport = async () => {
      if (!agentTarget) {
        return false;
      }
      const readScope = {
        agentId,
        sessionKey: session.sessionKey,
        storePath: session.storePath,
        sessionEntry,
        turnModel: resolvedSessionModel,
        requesterProfileId:
          admission.operatorAuthority?.profileId ??
          params.client?.authenticatedUserProfile?.profileId,
        assertCurrent: assertInputCurrent,
      };
      const readModels = await prepareSessionModelsList({
        context,
        client: params.client ?? null,
        authority: admission.operatorAuthority,
        audioInput: hasRecording
          ? revisions.some((revision) => revision !== undefined)
            ? "clip"
            : "legacy"
          : "file",
        request: {
          agentId,
          params: { view: "configured", sessionKey: session.sessionKey },
          includeManualSelection: true,
          requesterProfileId: readScope.requesterProfileId,
          readScope,
        },
        publicationScope: readScope,
        assertCurrent: assertInputCurrent,
      });
      assertInputCurrent();
      const { recording } = readModels(cfg).catalog;
      if (!recording?.supported) {
        return false;
      }
      if (revisions.some((revision) => revision !== undefined && revision !== recording.revision)) {
        throw new Error(
          "The recording destination changed. Your clip was not sent. Restore the original selection or record again.",
        );
      }
      if (hasRecording) {
        recordingRevision = recording.revision;
      }
      return true;
    };
    let audioSupport: Promise<boolean> | undefined;
    const supportsAudio = () => (audioSupport ??= readAudioSupport());
    if (hasRecording && !(await supportsAudio())) {
      throw new Error("Choose a model that accepts audio input to send this recording.");
    }
    if (
      recoveredInput &&
      (!agentTarget ||
        cfg.cloudWorkers?.requiredProfile ||
        !sessionEntry ||
        sessionEntry.deviceFolder ||
        sessionEntry.acp ||
        sessionEntry.pluginOwnerId)
    ) {
      mediaPathOffloads = mediaPathOffloads.map(asOrdinaryAudioUpload);
    }
    if (normalizedAttachments.length > 0) {
      const deviceFolder = Boolean(sessionEntry?.deviceFolder);
      const prepareAttachmentsStartedAtMs = performance.now();
      await measureDiagnosticsTimelineSpan(
        "gateway.chat_send.prepare_attachments",
        async () => {
          const imageSupport: { value: boolean | undefined } = {
            value: explicitOriginTargets.acp || explicitOriginTargetsPlugin ? true : undefined,
          };
          const resolveSupportsImages = async (): Promise<boolean> => {
            imageSupport.value ??= await resolveGatewayModelSupportsImages({
              loadGatewayModelCatalog: context.loadGatewayModelCatalog,
              loadGatewayModelCatalogSnapshot: context.loadGatewayModelCatalogSnapshot,
              agentId,
              provider: resolvedSessionModel?.provider,
              model: resolvedSessionModel?.model,
            });
            return imageSupport.value;
          };
          const uploaded = normalizedAttachments[0];
          let attachments = normalizedAttachments;
          if (uploaded?.imageUploadId) {
            const { claimChatImage } = await import("../chat-image-upload.js");
            const claim = await claimChatImage(
              params.client,
              request.p,
              uploaded,
              cfg,
              assertInputCurrent,
              sessionEntry?.sessionId,
            );
            attachments = [claim.attachment];
            releaseImageUpload = claim.release;
          }
          const parsed = await parseMessageWithAttachments(inboundMessage, attachments, {
            claimVideo: async (id) =>
              (await import("../chat-video-upload.js")).claimChatVideo(
                params.client,
                request.p,
                id,
              ),
            maxBytes: resolveChatAttachmentMaxBytes(cfg),
            log: context.logGateway,
            supportsImages: imageSupport.value ?? resolveSupportsImages,
            supportsAudio,
            acceptNonImage: true,
            ...(deviceFolder
              ? { imagesForModelOnly: { refusal: DEVICE_FOLDER_ATTACHMENTS_UNSUPPORTED } }
              : {}),
            signal: activeRunAbort.controller.signal,
            assertCurrent: assertInputCurrent,
          });
          const parsedSupportsImages = imageSupport.value !== false;
          offloadedRefs = parsed.offloadedRefs;
          parsedMessage = stripAttachmentMarkers(
            parsed.message,
            offloadedRefs.filter(
              (ref) =>
                ref.nativeAudio || (!parsedSupportsImages && ref.mimeType.startsWith("image/")),
            ),
          );
          if (normalizedAttachments.some((a) => a.videoUploadId !== undefined)) {
            const bytes =
              offloadedRefs.reduce((n, ref) => n + ref.sizeBytes, 0) +
              parsed.images.reduce((n, image) => n + Buffer.byteLength(image.data, "base64"), 0);
            if (bytes > chatVideoUploadLimit(cfg)) {
              throw new Error("The attachments are too large to send together.");
            }
          }
          parsedImages = parsed.images;
          imageOrder = parsed.imageOrder;
          mediaPathOffloads = offloadedRefs
            .filter((ref) => !ref.mimeType.startsWith("image/"))
            .map((ref) => ({
              path: ref.path,
              url: ref.mediaRef,
              contentType: ref.mimeType,
              fileName: ref.label,
              nativeAudio: ref.nativeAudio,
              audioUpload: ref.audioUpload,
              origin: ref.origin,
            }));
        },
        {
          phase: "agent-turn",
          config: cfg,
          attributes: {
            ...chatSendTraceAttributes,
            attachmentCount: normalizedAttachments.length,
          },
        },
      );
      assertInputCurrent();
      activeRunAbort.controller.signal.throwIfAborted();
      prepareAttachmentsMs = roundedChatSendTimingMs(
        performance.now() - prepareAttachmentsStartedAtMs,
      );
    }
  } catch (err) {
    const aborted =
      activeRunAbort.controller.signal.aborted &&
      (context.chatRunState.hasAbortMarker(clientRunId) ||
        Object.is(err, activeRunAbort.controller.signal.reason));
    if (!aborted) {
      activeRunAbort.cleanup();
    }
    await discardPreparedInboundMedia(offloadedRefs);
    if (aborted) {
      finishAbortedChatSend();
      return { ok: false as const };
    }
    cleanupAdmittedRun();
    clearAgentRunContext(clientRunId, lifecycleGeneration);
    logAttachmentFailure(context.logGateway, "chat.send attachment offload failed", err);
    respond(
      false,
      undefined,
      err instanceof SessionMutationAuthorizationChangedError
        ? err.error
        : errorShape(
            err instanceof MediaOffloadError ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST,
            String(err),
          ),
    );
    return { ok: false as const };
  }
  return {
    ok: true as const,
    value: {
      explicitOriginTargetsPlugin,
      imageOrder,
      mediaPathOffloads,
      offloadedRefs,
      parsedImages,
      parsedMessage,
      prepareAttachmentsMs,
      releaseImageUpload,
      ...(recordingRevision ? { recordingRevision } : {}),
    },
  };
}

export type PreparedChatSendAttachments = Extract<
  Awaited<ReturnType<typeof prepareChatSendAttachments>>,
  { ok: true }
>["value"];

export function bindChatSendPreparedMediaCustody(params: {
  admission: Pick<AdmittedChatSend, "setDiscardAbandonedPreparedMedia">;
  attachments: Pick<PreparedChatSendAttachments, "offloadedRefs">;
}): (recorder: UserTurnTranscriptRecorder) => void {
  let recorder: UserTurnTranscriptRecorder | undefined;
  params.admission.setDiscardAbandonedPreparedMedia(() => {
    if (!recorder || !retainsUserTurnTranscriptMedia(recorder)) {
      void discardPreparedInboundMedia(params.attachments.offloadedRefs);
    }
  });
  return (inputRecorder) => {
    recorder = inputRecorder;
  };
}
