import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_IDS,
  isControlUiClient,
  isNativeAppUiClient,
} from "../../../packages/gateway-protocol/src/client-info.js";
import { resolveAgentDir, resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { bindRequesterProfile } from "../../auto-reply/requester-profile.js";
import type { RuntimeMsgContext as MsgContext } from "../../auto-reply/templating.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  DEFAULT_ECHO_TRANSCRIPT_FORMAT,
  formatAudioTranscriptForAgent,
} from "../../media-understanding/echo-transcript.js";
import {
  asOrdinaryAudioUpload,
  isRecordedAudioFact,
  readPersistedMediaFacts,
  resolveMediaFactKind,
  type MediaFact,
} from "../../media/media-facts.js";
import { isProgressCardRefreshInputProvenance } from "../../sessions/input-provenance.js";
import { prepareSessionParticipantInput } from "../../sessions/session-participant-input.js";
import type {
  UserTurnInput,
  PersistedUserTurnMessage,
} from "../../sessions/user-turn-input.types.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import type { PreparedSkillLibrarySession } from "../../skills/library/selection.js";
import {
  isBrowserOperatorUiClient,
  isOperatorUiClient,
  isWebchatClient,
} from "../../utils/message-channel.js";
import {
  INLINE_IMAGE_DURABLE_OMISSION_MARKER,
  discardPreparedInboundMedia,
  persistInboundImagesForTranscript,
} from "../chat-attachments.js";
import { transferGatewayLocalUserIngress } from "../local-user-ingress.js";
import { resolveCreatorSandbox } from "../operator-role-policy.js";
import { readQueuedChatInputAdmission } from "../queued-chat-input-admission.js";
import { resolveOperatorSessionCreation } from "../session-creation-provenance.js";
import { resolveGatewayInputParticipant } from "../session-input-participant.js";
import { prepareSkillLibrarySessionCreation } from "../skill-library-session.js";
import { captureGatewayUiCommandTarget } from "../ui-command-target.js";
import type { AdmittedChatSend } from "./chat-send-admission.js";
import type { PreparedChatSendAttachments } from "./chat-send-attachments.js";
import { isChatSendTextCommand, type NormalizedChatSendRequest } from "./chat-send-request.js";
import type { PreparedChatSendSession } from "./chat-send-session.js";
import { resolveChatSendCallerContext } from "./gateway-client-identity.js";
import { isSyntheticGatewayCaller } from "./gateway-personal-caller.js";
import type { GatewayRequestContext, GatewayRequestHandlerOptions } from "./types.js";

const audioPreflightLoader = createLazyImportLoader(
  () => import("../../media-understanding/audio-preflight.js"),
);

async function prepareChatUiAudio(params: {
  agentId: string;
  cfg: OpenClawConfig | undefined;
  ctx: MsgContext;
  assertCurrent: () => void;
  clientInfo: NormalizedChatSendRequest["clientInfo"];
  entries: Awaited<ReturnType<typeof persistInboundImagesForTranscript>>["entries"];
  media: MediaFact[];
}): Promise<string | undefined> {
  const audio = params.cfg?.tools?.media?.audio;
  const transcriptEchoClient =
    isWebchatClient(params.clientInfo) ||
    isOperatorUiClient(params.clientInfo) ||
    params.clientInfo?.id === GATEWAY_CLIENT_IDS.MACOS_APP ||
    params.clientInfo?.id === GATEWAY_CLIENT_IDS.IOS_APP ||
    params.clientInfo?.id === GATEWAY_CLIENT_IDS.ANDROID_APP;
  const echoFormat = audio?.echoFormat ?? DEFAULT_ECHO_TRANSCRIPT_FORMAT;
  const echo = Boolean(
    transcriptEchoClient && audio?.echoTranscript && echoFormat.includes("{transcript}"),
  );
  const sources = params.ctx.media;
  if (!sources?.length || audio?.enabled === false) {
    return undefined;
  }
  const captionTargets = new Map<number, number>();
  for (const [factIndex, entry] of params.entries.entries()) {
    if (isRecordedAudioFact(entry.fact) && !entry.fact.audioCaption) {
      const index = sources.findIndex(
        (fact) => isRecordedAudioFact(fact) && fact.path === entry.path,
      );
      if (index >= 0) {
        captionTargets.set(index, factIndex);
      }
    }
  }
  const keepUploadTranscript = audio?.native === "all";
  const needsTranscript = (fact: MediaFact) =>
    resolveMediaFactKind(fact) === "audio" &&
    (!fact.nativeAudio || (keepUploadTranscript && fact.audioUpload === true));
  const echoOrdinary = echo && sources.some(needsTranscript);
  if (!captionTargets.size && !echoOrdinary) {
    return undefined;
  }
  params.assertCurrent();
  const transcriptCtx: MsgContext = keepUploadTranscript
    ? { ...params.ctx, media: sources.map(asOrdinaryAudioUpload) }
    : params.ctx;
  const transcript = await audioPreflightLoader
    .load()
    .then(async (preflight) => {
      const request = {
        ctx: transcriptCtx,
        ...(params.cfg
          ? {
              agentDir: resolveAgentDir(params.cfg, params.agentId),
              workspaceDir: resolveAgentWorkspaceDir(params.cfg, params.agentId),
            }
          : {}),
        cfg: {
          ...params.cfg,
          tools: {
            ...params.cfg?.tools,
            media: {
              ...params.cfg?.tools?.media,
              audio: { ...audio, echoTranscript: false },
            },
          },
        },
        assertCurrent: params.assertCurrent,
      };
      if (!captionTargets.size) {
        return preflight.transcribeAudioAttachments(request);
      }
      const automatic = !audio?.preferredModel?.trim();
      const local =
        automatic && params.cfg
          ? await import("../talk/session-config.js")
              .then(({ resolveLocalRecordingCaptionModel }) =>
                resolveLocalRecordingCaptionModel(request.cfg, params.agentId),
              )
              .catch(() => undefined)
          : undefined;
      if (automatic && !local) {
        return echoOrdinary ? preflight.transcribeAudioAttachments(request) : undefined;
      }
      params.assertCurrent();
      const result = await preflight.transcribeAudioWithCaptions({
        ...request,
        cfg: local
          ? {
              ...request.cfg,
              tools: {
                ...request.cfg.tools,
                media: {
                  ...request.cfg.tools.media,
                  models: [{ ...local, capabilities: ["audio"] }],
                  audio: {
                    ...request.cfg.tools.media.audio,
                    preferredModel: `${local.provider}/${local.model}`,
                  },
                },
              },
            }
          : request.cfg,
        captionIndexes: new Set(captionTargets.keys()),
        includeOrdinaryAudio: !local && echo,
      });
      for (const [index, audioCaption] of result.captions) {
        const factIndex = captionTargets.get(index);
        if (factIndex !== undefined) {
          params.media[factIndex] = { ...params.media[factIndex], audioCaption };
        }
      }
      return local && echoOrdinary
        ? preflight.transcribeAudioAttachments(request)
        : result.transcript;
    })
    .catch(() => undefined);
  params.assertCurrent();
  // Even an empty preflight can finish attachment selection. Do not retry it in the reply.
  if (keepUploadTranscript && echoOrdinary && transcriptCtx.MediaUnderstandingDecisions) {
    params.ctx.MediaUnderstandingDecisions = transcriptCtx.MediaUnderstandingDecisions;
    if (
      transcriptCtx.MediaUnderstandingDecisions.some((decision) => decision.capability === "audio")
    ) {
      for (const fact of [...params.media, ...sources]) {
        if (fact.audioUpload && fact.nativeAudio) {
          fact.audioSelectionComplete = true;
        }
      }
    }
  }
  if (!echoOrdinary || !transcript) {
    return undefined;
  }
  if (keepUploadTranscript) {
    const transcribedPaths = new Set(
      (transcriptCtx.media ?? []).flatMap((fact) =>
        fact.transcribed && fact.path ? [fact.path] : [],
      ),
    );
    for (const [index, entry] of params.entries.entries()) {
      const fact = params.media[index];
      if (fact?.audioUpload && transcribedPaths.has(entry.path)) {
        fact.transcribed = true;
      }
    }
    // Reply preparation reads these results, so it does not transcribe the recordings again.
    const { media: _media, ...transcribedCtx } = transcriptCtx;
    Object.assign(params.ctx, transcribedCtx);
    for (const fact of sources) {
      if (fact.path && transcribedPaths.has(fact.path)) {
        fact.transcribed = true;
      }
    }
  }
  params.ctx.Transcript = transcript;
  return echoFormat.replace("{transcript}", () => transcript);
}

type ChatSendManagedMediaApplyMode = "replace-empty" | "append-missing";

export function applyChatSendManagedMedia(
  ctx: MsgContext,
  media: MediaFact[],
  mode: ChatSendManagedMediaApplyMode = "replace-empty",
): void {
  if (media.length === 0) {
    return;
  }
  if (mode === "replace-empty") {
    if (!ctx.media || ctx.media.length === 0) {
      ctx.media = media;
    }
    return;
  }
  const existing = ctx.media ?? [];
  const existingPaths = new Set(existing.flatMap((fact) => (fact.path ? [fact.path] : [])));
  const missing = media.filter((fact) => !fact.path || !existingPaths.has(fact.path));
  if (missing.length > 0) {
    ctx.media = [...existing, ...missing];
  }
}

function buildChatSendPromptMedia(
  attachments: PreparedChatSendAttachments,
): MediaFact[] | undefined {
  const includeImages = attachments.imageOrder.includes("offloaded");
  const media: MediaFact[] = [];
  for (const ref of attachments.offloadedRefs) {
    if (ref.nativeAudio || (includeImages && ref.mimeType.startsWith("image/"))) {
      media.push({
        path: ref.path,
        url: ref.mediaRef,
        contentType: ref.mimeType,
        ...(ref.nativeAudio ? { nativeAudio: true } : {}),
        ...(ref.audioUpload ? { audioUpload: true } : {}),
      });
    }
  }
  if (!attachments.offloadedRefs.length) {
    for (const {
      path,
      url,
      contentType,
      nativeAudio,
      audioUpload,
    } of attachments.mediaPathOffloads) {
      if (nativeAudio) {
        media.push({ path, url, contentType, nativeAudio, audioUpload });
      }
    }
  }
  return media.length > 0 ? media : undefined;
}

export function isChatWindowClient(clientInfo: NormalizedChatSendRequest["clientInfo"]): boolean {
  return (
    isWebchatClient(clientInfo) ||
    isControlUiClient(clientInfo) ||
    clientInfo?.id === GATEWAY_CLIENT_IDS.TUI
  );
}

export function prepareChatSendUserTurn(params: {
  request: Pick<
    NormalizedChatSendRequest,
    | "clientInfo"
    | "participating"
    | "inboundMessage"
    | "suppressCommandInterpretation"
    | "systemInputProvenance"
    | "systemProvenanceReceipt"
    | "toolBindings"
  > & { p: Pick<NormalizedChatSendRequest["p"], "useTalkSettings" | "widgetPrompt"> };
  session: Pick<PreparedChatSendSession, "agentId" | "clientRunId" | "sessionKey"> &
    Partial<Pick<PreparedChatSendSession, "cfg">>;
  admission: Pick<AdmittedChatSend, "originatingRoute"> & Partial<AdmittedChatSend>;
  attachments: PreparedChatSendAttachments;
  client: GatewayRequestHandlerOptions["client"];
  logGateway: GatewayRequestContext["logGateway"];
  getConfig?: () => OpenClawConfig;
  assertInputCurrent?: () => void;
  userTurn: {
    baseInput: UserTurnInput;
    setInputPromise: (input: Promise<UserTurnInput>) => void;
  };
}) {
  const { request, session, admission, attachments, client, logGateway, userTurn } = params;
  const persistedMediaForTranscriptPromise = (async (): ReturnType<
    typeof persistInboundImagesForTranscript
  > => {
    if (attachments.parsedImages.length === 0 && attachments.offloadedRefs.length === 0) {
      return { entries: [], omission: "none" };
    }
    return await persistInboundImagesForTranscript({
      images: attachments.parsedImages,
      offloadedRefs: attachments.offloadedRefs,
      log: logGateway,
      logContext: "chat.send",
      assertCurrent: () => {
        admission.assertWorkAdmissionCurrent?.();
        admission.assertClientUploadAllowed?.();
      },
    });
  })();
  const pluginBoundMediaPromise = persistedMediaForTranscriptPromise.then((result) => {
    const entries = result.entries.filter(
      (entry) =>
        attachments.explicitOriginTargetsPlugin ||
        entry.imageKind === "inline" ||
        (entry.imageKind === "offloaded" &&
          !attachments.mediaPathOffloads.some((fact) => fact.contentType?.startsWith("image/"))),
    );
    const suppressPromptHydration = !attachments.explicitOriginTargetsPlugin;
    return entries.map((entry): MediaFact =>
      Object.assign(
        {
          path: entry.path,
          contentType: entry.fact.contentType ?? "application/octet-stream",
        },
        entry.fact.fileName ? { fileName: entry.fact.fileName } : {},
        suppressPromptHydration && (entry.imageKind === "inline" || entry.imageKind === "offloaded")
          ? { hydrationSuppressed: true }
          : {},
      ),
    );
  });
  void pluginBoundMediaPromise.catch(() => undefined);
  const commandBody = request.inboundMessage;
  const suppressCommands = request.suppressCommandInterpretation || Boolean(request.participating);
  const commandSource = isChatSendTextCommand(request) ? "text" : undefined;
  const buildTextContext = (text: string) => {
    const parsedMessage =
      text === request.inboundMessage
        ? attachments.parsedMessage
        : `${text}${attachments.parsedMessage.slice(request.inboundMessage.length)}`;
    const body = request.systemProvenanceReceipt
      ? [request.systemProvenanceReceipt, parsedMessage].filter(Boolean).join("\n\n")
      : parsedMessage;
    return {
      Body: body,
      BodyForAgent: body,
      BodyForCommands: text,
      RawBody: parsedMessage,
      CommandBody: text,
    };
  };
  const queuedFollowupOwnerDeviceId = normalizeOptionalString(client?.connect?.device?.id);
  const queuedFollowupOwnerConnId = normalizeOptionalString(client?.connId);
  const gatewayUiCommandTarget = captureGatewayUiCommandTarget(client);
  const queuedFollowupOwnerKey = queuedFollowupOwnerDeviceId
    ? `device:${queuedFollowupOwnerDeviceId}`
    : queuedFollowupOwnerConnId
      ? `connection:${queuedFollowupOwnerConnId}`
      : undefined;
  const { originatingChannel, originatingTo, accountId, messageThreadId, explicitDeliverRoute } =
    admission.originatingRoute;
  const creation = resolveOperatorSessionCreation(client);
  admission.assertWorkAdmissionCurrent?.();
  const sandbox = session.cfg ? resolveCreatorSandbox(session.cfg, creation) : undefined;
  const typedInChatWindow =
    isChatWindowClient(request.clientInfo) &&
    request.p.useTalkSettings !== true &&
    request.p.widgetPrompt !== true &&
    !attachments.recordingRevision &&
    (!request.systemInputProvenance || request.systemInputProvenance.kind === "external_user");
  const ctx: MsgContext = {
    ...buildTextContext(commandBody),
    SenderTimeZone: userTurn.baseInput.transport?.senderTimeZone,
    ...(userTurn.baseInput.transport?.senderTimeZone
      ? { Timestamp: userTurn.baseInput.timestamp }
      : {}),
    InputProvenance: request.systemInputProvenance,
    ...(typedInChatWindow ? { TypedInChatWindow: true as const } : {}),
    ...(isProgressCardRefreshInputProvenance(request.systemInputProvenance)
      ? { InternalTurnSource: "progress-card-refresh" as const }
      : {}),
    SessionKey: session.sessionKey,
    AgentId: session.agentId,
    OriginatingTo: originatingTo,
    ExplicitDeliverRoute: explicitDeliverRoute,
    AccountId: accountId,
    MessageThreadId: messageThreadId,
    ...(commandSource ? { CommandSource: commandSource } : {}),
    CommandAuthorized: !suppressCommands,
    CommandTurn: commandSource
      ? {
          kind: "text-slash",
          source: commandSource,
          authorized: true,
          body: commandBody,
        }
      : {
          kind: "normal",
          source: "message",
          authorized: false,
          body: commandBody,
        },
    ...(suppressCommands ? { CommandInterpretationSuppressed: true } : {}),
    MessageSid: session.clientRunId,
    SessionCreation: { ...creation, ...(sandbox ? { sandbox } : {}) },
    ...resolveChatSendCallerContext(client, request.clientInfo, originatingChannel),
    GatewayRunToolBindings: request.toolBindings,
    TurnGrant: admission.operatorAuthority?.grant,
    GatewayUiCommandTarget: gatewayUiCommandTarget,
  };
  if (request.participating) {
    delete ctx.ApprovalReviewerDeviceId;
  }
  const recoveredRequester = readQueuedChatInputAdmission(session.clientRunId)?.requesterProfile;
  const requester = client?.authenticatedUserProfile;
  const externalInput =
    !request.systemInputProvenance || request.systemInputProvenance.kind === "external_user";
  if (recoveredRequester && externalInput) {
    bindRequesterProfile(ctx, {
      ...recoveredRequester,
      isCurrent: () => {
        try {
          admission.assertWorkAdmissionCurrent?.();
          return recoveredRequester.isCurrent();
        } catch {
          return false;
        }
      },
    });
  } else if (
    client &&
    requester &&
    (client.authenticatedUserId || client.internal?.authenticatedOperator) &&
    (isBrowserOperatorUiClient(request.clientInfo) || isNativeAppUiClient(request.clientInfo)) &&
    !isSyntheticGatewayCaller(client) &&
    externalInput
  ) {
    const authenticatedUserId = client.authenticatedUserId;
    const { profileId, displayName } = requester;
    bindRequesterProfile(ctx, {
      id: profileId,
      displayName,
      isCurrent: () => {
        try {
          admission.assertWorkAdmissionCurrent?.();
        } catch {
          return false;
        }
        return (
          !client.invalidated &&
          !client.connectionSignal?.aborted &&
          !isSyntheticGatewayCaller(client) &&
          Boolean(client.authenticatedUserId || client.internal?.authenticatedOperator) &&
          client.authenticatedUserId === authenticatedUserId &&
          client.authenticatedUserProfile?.profileId === profileId
        );
      },
    });
  }
  if (client) {
    transferGatewayLocalUserIngress(client, ctx);
  }
  if (attachments.mediaPathOffloads.length > 0) {
    ctx.media = attachments.mediaPathOffloads.map((fact) => {
      if (!fact.audioCaption) {
        return fact;
      }
      const { audioCaption: _caption, ...source } = fact;
      return source;
    });
  }
  const mediaPathOffloadsIncludeImages = attachments.mediaPathOffloads.some((fact) =>
    fact.contentType?.startsWith("image/"),
  );
  let transcriptEchoForAgent: string | undefined;
  let machineTranscriptForAgent: string | undefined;
  let inlineImageOmitted = false;
  userTurn.setInputPromise(
    persistedMediaForTranscriptPromise.then(async (result) => {
      inlineImageOmitted = result.omission === "inline-image-save-failed";
      const media = result.entries.map((entry) => entry.fact);
      const slots = result.entries.flatMap((entry, factIndex) =>
        entry.imageKind ? [{ kind: entry.imageKind, factIndex }] : [],
      );
      const assertTranscriptCurrent =
        params.assertInputCurrent ??
        (() => {
          admission.assertWorkAdmissionCurrent?.();
          admission.assertClientUploadAllowed?.();
        });
      const transcriptEcho = await prepareChatUiAudio({
        agentId: session.agentId,
        cfg: session.cfg,
        ctx,
        assertCurrent: assertTranscriptCurrent,
        clientInfo: request.clientInfo,
        entries: result.entries,
        media,
      });
      if (transcriptEcho !== undefined && ctx.Transcript) {
        transcriptEchoForAgent = transcriptEcho;
        machineTranscriptForAgent = formatAudioTranscriptForAgent(ctx.Transcript);
      }
      return {
        ...userTurn.baseInput,
        ...(transcriptEcho
          ? { text: [userTurn.baseInput.text, transcriptEcho].filter(Boolean).join("\n") }
          : {}),
        ...(result.omission === "inline-image-save-failed"
          ? {
              text: [userTurn.baseInput.text, transcriptEcho, INLINE_IMAGE_DURABLE_OMISSION_MARKER]
                .filter(Boolean)
                .join("\n"),
            }
          : {}),
        ...(media.length > 0 ? { media } : {}),
        ...(slots.length > 0 ? { mediaImageLayout: { slots } } : {}),
      };
    }),
  );
  const participant =
    recoveredRequester && externalInput && recoveredRequester.isCurrent()
      ? { type: "profile" as const, id: recoveredRequester.id }
      : resolveGatewayInputParticipant(client, request.systemInputProvenance);
  if (participant) {
    prepareSessionParticipantInput(ctx, participant, userTurn.baseInput.timestamp);
  }
  return {
    prepareSessionCreation: async (library?: PreparedSkillLibrarySession) => {
      if (!request.systemInputProvenance) {
        const prepared = await prepareSkillLibrarySessionCreation(
          client,
          params.getConfig ?? session.cfg ?? {},
          creation,
          library,
        );
        admission.assertWorkAdmissionCurrent?.();
        ctx.SessionCreation = { ...prepared, ...(sandbox ? { sandbox } : {}) };
      }
    },
    applyApprovedText: (text: string) => {
      if (text === request.inboundMessage.trim() && !machineTranscriptForAgent) {
        return;
      }
      Object.assign(ctx, buildTextContext(text));
      let approvedCaption = text;
      if (machineTranscriptForAgent) {
        const omissionSuffix =
          inlineImageOmitted && text.endsWith("\n" + INLINE_IMAGE_DURABLE_OMISSION_MARKER)
            ? INLINE_IMAGE_DURABLE_OMISSION_MARKER
            : undefined;
        const captionAndEcho = omissionSuffix ? text.slice(0, -(omissionSuffix.length + 1)) : text;
        const retainedEcho =
          transcriptEchoForAgent !== undefined &&
          (captionAndEcho === transcriptEchoForAgent ||
            captionAndEcho.endsWith("\n" + transcriptEchoForAgent));
        approvedCaption =
          retainedEcho && transcriptEchoForAgent !== undefined
            ? captionAndEcho === transcriptEchoForAgent
              ? ""
              : captionAndEcho.slice(0, -(transcriptEchoForAgent.length + 1))
            : captionAndEcho;
        const approvedContext = buildTextContext(approvedCaption);
        ctx.agentText = [
          approvedContext.BodyForAgent,
          retainedEcho ? machineTranscriptForAgent : undefined,
          omissionSuffix,
        ]
          .filter(Boolean)
          .join("\n");
        ctx.BodyForAgent = ctx.agentText;
        if (!retainedEcho) {
          ctx.Transcript = undefined;
        }
        ctx.MediaUnderstandingTranscriptText = retainedEcho ? text : undefined;
        ctx.BodyForCommands = approvedContext.BodyForCommands;
        ctx.CommandBody = approvedContext.CommandBody;
        ctx.RawBody = approvedContext.RawBody;
      }
      if (ctx.CommandTurn) {
        ctx.CommandTurn = { ...ctx.CommandTurn, body: approvedCaption };
      }
    },
    discardUnreferencedMedia: async (approved: PersistedUserTurnMessage | undefined) => {
      if (!approved) {
        return;
      }
      const retained = new Set(
        (readPersistedMediaFacts(approved) ?? []).flatMap((fact) => [fact.url, fact.path]),
      );
      const prepared = await persistedMediaForTranscriptPromise;
      await discardPreparedInboundMedia(
        prepared.entries.filter(
          (entry) => !retained.has(entry.fact.url) && !retained.has(entry.path),
        ),
        logGateway,
      );
    },
    accountId,
    ctx,
    isInternalTextSlashCommandTurn: commandSource === "text",
    queuedFollowupOwnerKey,
    pluginBoundMediaPromise,
    managedMediaApplyMode: attachments.explicitOriginTargetsPlugin
      ? ("replace-empty" as const)
      : ("append-missing" as const),
    replyOptionImages: mediaPathOffloadsIncludeImages
      ? undefined
      : attachments.parsedImages.length > 0
        ? attachments.parsedImages
        : undefined,
    replyOptionMedia: buildChatSendPromptMedia(attachments),
  };
}
