import { performance } from "node:perf_hooks";
import { isNativeAudioMime } from "@openclaw/media-core/constants";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { isDefaultAgentRuntimeId } from "../../agents/agent-runtime-id.js";
import { findModelCatalogEntry, findModelInCatalog } from "../../agents/model-catalog-lookup.js";
import { hasLegacyAutoFallbackWithoutOrigin } from "../../config/sessions/model-override-provenance.js";
import { clearAgentRunContext } from "../../infra/agent-run-registry.js";
import { measureDiagnosticsTimelineSpan } from "../../infra/diagnostics-timeline.js";
import { readPersistedMediaFacts, type MediaFact } from "../../media/media-facts.js";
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
import { resolveSessionCatalogRuntime } from "./chat-metadata-session-projection.js";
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
  let parsedMessage = inboundMessage;
  let parsedImages: Awaited<ReturnType<typeof parseMessageWithAttachments>>["images"] = [];
  let imageOrder: Awaited<ReturnType<typeof parseMessageWithAttachments>>["imageOrder"] = [];
  let offloadedRefs: OffloadedRef[] = [];
  let mediaPathOffloads: MediaFact[] = [];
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

    const recordings = normalizedAttachments.flatMap((item, index) =>
      item.type === "native-audio" ? [index] : [],
    );
    const hasRecording =
      recordings.length > 0 || mediaPathOffloads.some((fact) => fact.nativeAudio);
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
    if (hasRecording) {
      const unsupported = "Choose a model that accepts audio input to send this recording.";
      if (
        explicitOriginTargets.acp ||
        explicitOriginTargetsPlugin ||
        !resolvedSessionModel?.model
      ) {
        throw new Error(unsupported);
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
      const {
        catalog: { models },
        resolveAllowedModel,
      } = readModels(cfg);
      const selection = !sessionEntry?.modelSelectionLocked
        ? resolveAllowedModel(resolvedSessionModel)
        : resolvedSessionModel;
      if (!selection) {
        throw new Error(unsupported);
      }
      const { provider, model } = selection;
      const row = findModelInCatalog(models, provider, model);
      const replacement =
        resolvedSessionModel.replacedOverride ||
        resolvedSessionModel.channelSelection === "replacement" ||
        provider !== resolvedSessionModel.provider ||
        model !== resolvedSessionModel.model ||
        (!sessionEntry?.modelSelectionLocked &&
          (hasLegacyAutoFallbackWithoutOrigin(sessionEntry) ||
            (sessionEntry?.providerOverride && sessionEntry.providerOverride !== provider)));
      const runtime = resolveSessionCatalogRuntime(
        sessionEntry,
        replacement ? { cfg, provider } : undefined,
      );
      const selected =
        isDefaultAgentRuntimeId(runtime) || row?.agentRuntime?.id === runtime
          ? row
          : row?.runtimeChoices?.find((choice) => choice.agentRuntime.id === runtime);
      if (
        !selected ||
        selected.available === false ||
        (selected.agentRuntime && selected.agentRuntime.id !== "openclaw")
      ) {
        throw new Error(unsupported);
      }
      if (!selected.input?.includes("audio")) {
        const snapshot = await context.loadGatewayModelCatalogSnapshot?.({ agentId });
        assertInputCurrent();
        const entry = findModelCatalogEntry(snapshot?.entries ?? [], { provider, modelId: model });
        if (
          entry?.api !== "openai-responses" ||
          !snapshot?.acceptedDiscoveryOrigins?.some((origin) => origin.provider === entry.provider)
        ) {
          throw new Error(unsupported);
        }
      }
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
          const parsed = await parseMessageWithAttachments(inboundMessage, normalizedAttachments, {
            claimVideo: async (id) =>
              (await import("../chat-video-upload.js")).claimChatVideo(
                params.client,
                request.p,
                id,
              ),
            maxBytes: resolveChatAttachmentMaxBytes(cfg),
            log: context.logGateway,
            supportsImages: imageSupport.value ?? resolveSupportsImages,
            acceptNonImage: true,
            ...(deviceFolder
              ? { imagesForModelOnly: { refusal: DEVICE_FOLDER_ATTACHMENTS_UNSUPPORTED } }
              : {}),
            signal: activeRunAbort.controller.signal,
            assertCurrent: assertInputCurrent,
          });
          const parsedSupportsImages = imageSupport.value !== false;
          offloadedRefs = parsed.offloadedRefs;
          for (const index of recordings) {
            const ref = offloadedRefs.find((entry) => entry.sourceIndex === index);
            if (!ref || !isNativeAudioMime(ref.mimeType)) {
              throw new Error("Recordings must be WAV or MP3 audio.");
            }
            ref.nativeAudio = true;
          }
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
