import { isPassThroughRemoteMediaSource } from "@openclaw/media-core/media-source-url";
import { isAudioFileName } from "@openclaw/media-core/mime";
import { isCloudWorkerPlacementState } from "../../../packages/gateway-protocol/src/schema/session-placement-state.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { participationAllowsTool } from "../../agents/participation-ceiling.js";
import type { RequesterOrigin } from "../../agents/requester-origin.js";
import { resolveSessionPermissionCoreToolPolicy } from "../../agents/session-permission-exec-mode.js";
import { resolveEffectiveToolFsWorkspaceOnly } from "../../agents/tool-fs-policy.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyMediaFailure,
  type ReplyPayload,
} from "../../auto-reply/reply-payload.js";
import type { ReplyDispatchOperation } from "../../auto-reply/reply/reply-dispatcher.types.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import { retainPreparedSessionEntryPredicate } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import type { CapturedSessionEntryReadSource } from "../../config/sessions/session-entry-read-source.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { collectReplyMediaEntries } from "../../infra/outbound/reply-media-entries.js";
import { WEBCHAT_LOCAL_MEDIA_MAX_BYTES } from "../../media/configured-max-bytes.js";
import {
  appendLocalMediaParentRoots,
  getAgentScopedMediaLocalRoots,
} from "../../media/local-roots.js";
import { resolveAgentScopedOutboundMediaAccess } from "../../media/read-capability.js";
import { getMediaDir } from "../../media/store.js";
import { resolveSendableOutboundReplyParts } from "../../plugin-sdk/reply-payload.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import {
  captureChannelReadAuthority,
  withChannelReadAuthority,
} from "../../shared/channel-read-authority.js";
import { findCanonicalStoreMatch } from "../session-utils-store-selection.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import { loadIncognitoGatewaySessionEntryReadOnly } from "../session-utils.js";
import { resolveSessionWorkerPlacementContext } from "../session-worker-placement-context.js";
import { resolveSessionWorkspaceRoots } from "../session-workspace-roots.js";
import type { WorkerSessionPlacementRecord } from "../worker-environments/placement-record.js";
import { readSessionWorkerPlacementAsync } from "../worker-environments/session-placement-lifecycle.js";
import { formatForLog } from "../ws-log.js";
import {
  buildAssistantReplyContentFromInputs,
  hasAssistantDisplayMediaContent,
} from "./chat-assistant-content.js";
import {
  readChatSendReplyPayload,
  replaceChatSendReplyPayload,
} from "./chat-send-command-replies.js";
import { buildWebchatAssistantMessageFromReplyPayloads } from "./chat-webchat-media.js";
import type { GatewayRequestContext } from "./types.js";

export type WebchatReplyMediaRequesterContext = Pick<
  MsgContext,
  | "SenderId"
  | "SenderName"
  | "SenderUsername"
  | "SenderE164"
  | "GroupChannel"
  | "GroupSpace"
  | "Provider"
  | "Surface"
> &
  Pick<Partial<AdmittedRunOperatorAuthority>, "participationCeiling"> & {
    ownerOrigin?: RequesterOrigin;
    workerPermissions?: Pick<SessionEntry, "permissionMode">;
    startConfig?: OpenClawConfig;
  };

type WebchatReplyMediaScope = {
  workerPermissions?: Pick<SessionEntry, "permissionMode">;
  cfg: OpenClawConfig;
  agentId: string;
  sessionEntry: SessionEntry | undefined;
  readSource?: CapturedSessionEntryReadSource;
  requesterContext?: WebchatReplyMediaRequesterContext;
  sessionKey?: string;
  accountId?: string;
  assertCurrent?: () => void;
};

function resolveRequesterPolicyContext(requester?: WebchatReplyMediaRequesterContext) {
  return {
    requesterOrigin: requester?.ownerOrigin,
    requesterIsOwner: requester?.ownerOrigin !== undefined,
    requesterSenderId: requester?.SenderId,
    requesterSenderName: requester?.SenderName,
    requesterSenderUsername: requester?.SenderUsername,
    requesterSenderE164: requester?.SenderE164,
    groupChannel: requester?.GroupChannel,
    groupSpace: requester?.GroupSpace,
    messageProvider: requester?.Surface ?? requester?.Provider,
  };
}

function webchatReplyMediaAuthority(
  scope: WebchatReplyMediaScope,
  placement: WorkerSessionPlacementRecord | undefined,
) {
  const entry = scope.sessionEntry;
  const workspace = resolveWebchatReplyWorkspace(scope, placement);
  return {
    workspace,
    key: JSON.stringify([
      entry?.sessionId,
      entry?.lifecycleRevision,
      entry?.execNode,
      entry?.repositoryWorkspaceId,
      workspace.managedOnly,
      workspace.workspaceDir,
      ...(scope.workerPermissions
        ? []
        : [entry?.permissionMode, resolveWebchatReplyWorkspaceOnly(scope)]),
    ]),
  };
}

export function captureWebchatReplyMediaAuthority(
  scope: WebchatReplyMediaScope,
  placement: WorkerSessionPlacementRecord | undefined,
) {
  const expected = webchatReplyMediaAuthority(scope, placement);
  return {
    workspace: expected.workspace,
    matches: (
      sessionEntry: SessionEntry | undefined,
      currentPlacement: WorkerSessionPlacementRecord | undefined,
      cfg = scope.cfg,
    ) =>
      webchatReplyMediaAuthority({ ...scope, sessionEntry, cfg }, currentPlacement).key ===
      expected.key,
  };
}

export async function captureWebchatReplyMediaScope(
  request: Omit<WebchatReplyMediaScope, "sessionEntry"> & {
    sessionKey: string;
    sessionLoadOptions?: Parameters<typeof loadIncognitoGatewaySessionEntryReadOnly>[1];
  },
) {
  const params = { ...request, cfg: request.requesterContext?.startConfig ?? request.cfg };
  const workerPermissions = params.workerPermissions ?? params.requesterContext?.workerPermissions;
  const readPlacement = (entry: SessionEntry | undefined) =>
    entry?.sessionId && !entry.execNode && !entry.repositoryWorkspaceId
      ? resolveSessionWorkerPlacementContext()
          .workerSessionPlacementService?.getMany([entry.sessionId])
          .get(entry.sessionId)
      : undefined;
  let retained: ReturnType<typeof retainPreparedSessionEntryPredicate> | undefined;
  let active = true;
  const release = () => {
    active = false;
    retained?.release();
  };
  try {
    const loaded = await loadGatewaySessionEntryReadOnlyInWorker({
      cfg: params.cfg,
      key: params.sessionKey,
      ...params.sessionLoadOptions,
      agentId: params.sessionLoadOptions?.agentId ?? params.agentId,
      onSelected: (target) => {
        const entry = findCanonicalStoreMatch(target.store, target.storeKeys)?.entry;
        retained?.release();
        const selectedAuthority = captureWebchatReplyMediaAuthority(
          { ...params, workerPermissions, sessionEntry: entry },
          undefined,
        );
        const source = target.capturedReadSource;
        if (typeof source?.databaseIdentity === "string") {
          retained = retainPreparedSessionEntryPredicate({
            databaseIdentity: `file:${source.databaseIdentity}`,
            sessionKey: target.canonicalKey,
            entry,
            matches: (_before, after) => selectedAuthority.matches(after, undefined),
          });
        }
      },
    });
    const sessionEntry =
      loaded.entry && workerPermissions ? { ...loaded.entry, ...workerPermissions } : loaded.entry;
    const scope = {
      ...params,
      workerPermissions,
      sessionEntry,
      readSource: loaded.capturedReadSource,
    };
    const placement =
      sessionEntry?.sessionId && !sessionEntry.execNode && !sessionEntry.repositoryWorkspaceId
        ? await readSessionWorkerPlacementAsync({
            context: resolveSessionWorkerPlacementContext(),
            sessionId: sessionEntry.sessionId,
          })
        : undefined;
    const selectedAuthority = captureWebchatReplyMediaAuthority(scope, placement);
    return {
      ...scope,
      workspace: selectedAuthority.workspace,
      release,
      prepareRead: () => retained?.prepareRead(),
      assertCurrent: () => {
        params.assertCurrent?.();
        const current = isIncognitoSessionKey(params.sessionKey)
          ? loadIncognitoGatewaySessionEntryReadOnly(
              params.sessionKey,
              params.sessionLoadOptions,
              params.cfg,
            ).entry
          : sessionEntry;
        if (
          !active ||
          (retained && !retained.isCurrent()) ||
          !selectedAuthority.matches(current, readPlacement(current))
        ) {
          throw new Error("Session media access changed before attachment delivery.");
        }
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}

type WebchatReplyMediaPreparationParams = {
  scope: Awaited<ReturnType<typeof captureWebchatReplyMediaScope>>;
  inputs: readonly ReplyDispatchOperation[];
  storePath?: string;
  transcriptTarget?: { sessionKey: string; agentId?: string };
  abortSignal?: AbortSignal;
  includeSensitiveMedia?: boolean;
  includeSensitiveDisplay?: boolean;
  targetAssistantMessageIndex?: number;
  preservePrecedingInputAnswers?: boolean;
  preserveAllDeliveryCaptions?: boolean;
  logGateway?: Pick<GatewayRequestContext["logGateway"], "warn">;
};

type WebchatReplyContent = Awaited<ReturnType<typeof buildAssistantReplyContentFromInputs>> & {
  mediaMessage: Awaited<ReturnType<typeof buildWebchatAssistantMessageFromReplyPayloads>>;
  broadcastContent: Awaited<
    ReturnType<typeof buildAssistantReplyContentFromInputs>
  >["assistantContent"];
  managedMediaPrepareFailed: boolean;
};

export async function withPreparedWebchatReplyMedia<T>(
  params: WebchatReplyMediaPreparationParams,
  prepare: (media: {
    payloads: ReplyPayload[];
    inputsByIndex: ReplyDispatchOperation[][];
    buildContent: (inputs: readonly ReplyDispatchOperation[]) => Promise<WebchatReplyContent>;
  }) => Promise<T>,
): Promise<T> {
  const scope = params.scope;
  const sourcePayloads = params.inputs.map(readChatSendReplyPayload);
  const hasMedia = sourcePayloads.some(
    (payload) => resolveSendableOutboundReplyParts(payload).mediaUrls.length > 0,
  );
  const publication = scope.prepareRead();
  if (publication) {
    await publication;
  }
  return await withChannelReadAuthority(
    scope.assertCurrent,
    async () => {
      const payloads = await normalizeWebchatReplyMediaPathsForDisplay({
        ...scope,
        payloads: sourcePayloads,
      });
      const inputsByIndex = params.inputs.map((input, index) => {
        const payload = payloads[index];
        return payload ? replaceChatSendReplyPayload(input, payload) : [];
      });
      const localRoots = hasMedia
        ? getWebchatReplyMediaLocalRoots({ ...scope, storePath: params.storePath })
        : [];
      return prepare({
        payloads,
        inputsByIndex,
        buildContent: async (inputs) => {
          let managedMediaPrepareFailed = false;
          const mediaMessage = await buildWebchatAssistantMessageFromReplyPayloads(
            inputs.map(readChatSendReplyPayload),
            {
              localRoots,
              assertCurrent: captureChannelReadAuthority(),
              onLocalAudioAccessDenied: (err) => {
                params.logGateway?.warn(
                  `webchat audio embedding denied local path: ${formatForLog(err)}`,
                );
              },
            },
          );
          const content = await buildAssistantReplyContentFromInputs({
            sessionKey: params.transcriptTarget?.sessionKey ?? scope.sessionKey,
            agentId: params.transcriptTarget?.agentId ?? scope.agentId,
            inputs,
            transcriptMediaMessage: mediaMessage,
            managedMediaLocalRoots: localRoots,
            assertCurrent: scope.assertCurrent,
            abortSignal: params.abortSignal,
            includeSensitiveMedia: params.includeSensitiveMedia,
            includeSensitiveDisplay: params.includeSensitiveDisplay,
            targetAssistantMessageIndex: params.targetAssistantMessageIndex,
            preservePrecedingInputAnswers: params.preservePrecedingInputAnswers,
            preserveAllDeliveryCaptions: params.preserveAllDeliveryCaptions,
            onManagedMediaPrepareError: (message) => {
              managedMediaPrepareFailed = true;
              params.logGateway?.warn(`webchat media embedding skipped attachment: ${message}`);
            },
            onSensitiveDisplayPrepareError: (message) => {
              params.logGateway?.warn(`webchat sensitive display skipped attachment: ${message}`);
            },
          });
          const broadcastContent = hasAssistantDisplayMediaContent(content.assistantContent)
            ? content.assistantContent
            : hasAssistantDisplayMediaContent(mediaMessage?.content)
              ? mediaMessage?.content
              : content.assistantContent;
          return { ...content, mediaMessage, broadcastContent, managedMediaPrepareFailed };
        },
      });
    },
    hasMedia ? params.abortSignal : undefined,
  );
}

export async function prepareWebchatReplyMediaForDisplay(
  params: WebchatReplyMediaPreparationParams,
) {
  return withPreparedWebchatReplyMedia(
    params,
    async ({ payloads, inputsByIndex, buildContent }) => {
      const inputs = inputsByIndex.flat();
      return { ...(await buildContent(inputs)), inputs, payloads };
    },
  );
}

function resolveWebchatReplyWorkspace(
  params: WebchatReplyMediaScope,
  placement: WorkerSessionPlacementRecord | undefined,
) {
  const entry = params.sessionEntry;
  const participation = params.requesterContext?.participationCeiling;
  const managedOnly = Boolean(
    (participation && !participationAllowsTool(participation, "read")) ||
    entry?.execNode ||
    entry?.deviceFolder ||
    entry?.repositoryWorkspaceId ||
    isCloudWorkerPlacementState(placement?.state),
  );
  return {
    managedOnly,
    workspaceDir:
      !managedOnly && entry
        ? (participation?.source?.root ??
          entry.sessionRoot ??
          resolveSessionWorkspaceRoots(params.cfg, params.agentId, entry).root)
        : resolveAgentWorkspaceDir(params.cfg, params.agentId),
  };
}

function resolveWebchatReplyWorkspaceOnly(params: WebchatReplyMediaScope): boolean {
  if (params.requesterContext?.participationCeiling) {
    return true;
  }
  const mode = params.sessionEntry?.permissionMode;
  return mode
    ? resolveSessionPermissionCoreToolPolicy({ mode }).workspaceOnly
    : resolveEffectiveToolFsWorkspaceOnly(params);
}

export function getWebchatReplyMediaLocalRoots(
  params: Awaited<ReturnType<typeof captureWebchatReplyMediaScope>> & { storePath?: string },
): readonly string[] {
  const { managedOnly, workspaceDir } = params.workspace;
  if (managedOnly) {
    return [getMediaDir()];
  }
  const workspaceRoots = getAgentScopedMediaLocalRoots(params.cfg, params.agentId, workspaceDir);
  const roots = resolveWebchatReplyWorkspaceOnly(params)
    ? workspaceRoots
    : [
        ...new Set([
          ...getAgentScopedMediaLocalRoots(params.cfg, params.agentId),
          ...workspaceRoots,
        ]),
      ];
  return (
    resolveAgentScopedOutboundMediaAccess({
      cfg: params.cfg,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      accountId: params.accountId,
      workspaceDir,
      workspaceOnly: resolveWebchatReplyWorkspaceOnly(params),
      localRoots: appendLocalMediaParentRoots(
        roots,
        params.storePath ? [params.storePath] : undefined,
      ),
      ...resolveRequesterPolicyContext(params.requesterContext),
    }).localRoots ?? []
  );
}

function shouldPreserveDisplayMediaUrl(payload: ReplyPayload, mediaUrl: string): boolean {
  return (
    mediaUrl.trim().toLowerCase().startsWith("data:") ||
    (isAudioFileName(mediaUrl) &&
      (isPassThroughRemoteMediaSource(mediaUrl) || payload.trustedLocalMedia === true))
  );
}

export async function normalizeWebchatReplyMediaPathsForDisplay(
  params: Awaited<ReturnType<typeof captureWebchatReplyMediaScope>> & {
    payloads: ReplyPayload[];
  },
): Promise<ReplyPayload[]> {
  return await withChannelReadAuthority(params.assertCurrent, async () => {
    if (
      params.payloads.every(
        (payload) =>
          payload.sensitiveMedia === true ||
          resolveSendableOutboundReplyParts(payload).mediaUrls.every((url) =>
            shouldPreserveDisplayMediaUrl(payload, url),
          ),
      )
    ) {
      return params.payloads;
    }
    const { managedOnly, workspaceDir } = params.workspace;
    if (!workspaceDir) {
      return params.payloads;
    }
    const assertCurrent = captureChannelReadAuthority();
    const { applyPreparedReplyMedia, createReplyMediaSourcePreparer } =
      await import("../../auto-reply/reply/reply-media-paths.js");
    assertCurrent?.();
    const workspaceOnly = resolveWebchatReplyWorkspaceOnly(params);
    const createPreparer = (sourceRoot?: string) =>
      createReplyMediaSourcePreparer(
        {
          sourceRoot,
          cfg: params.cfg,
          sessionKey: params.sessionKey,
          agentId: params.agentId,
          workspaceDir,
          sessionWorkspaceDir: workspaceOnly && !managedOnly ? workspaceDir : undefined,
          workspaceOnly,
          allowHostWorkspace: !managedOnly,
          accountId: params.accountId,
          ...resolveRequesterPolicyContext(params.requesterContext),
          localMediaMaxBytes: WEBCHAT_LOCAL_MEDIA_MAX_BYTES,
        },
        params.readSource,
      );
    const prepareCreated = createPreparer();
    const prepareNamed = params.requesterContext?.participationCeiling
      ? createPreparer(workspaceDir)
      : undefined;
    const normalizeMediaPaths = async (payload: ReplyPayload) => {
      const urls = resolveSendableOutboundReplyParts(payload).mediaUrls;
      const created = getReplyPayloadMetadata(payload)?.toolCreatedMediaUrls;
      const named =
        prepareNamed && !payload.trustedLocalMedia
          ? collectReplyMediaEntries(payload, urls).flatMap(({ url, attachment }) =>
              attachment?.trustedLocalMedia || created?.includes(url) ? [] : [url],
            )
          : [];
      return applyPreparedReplyMedia(payload, [
        ...(await prepareCreated(urls.filter((url) => !named.includes(url)))),
        ...((await prepareNamed?.(named)) ?? []),
      ]);
    };
    const normalized: ReplyPayload[] = [];
    for (const payload of params.payloads) {
      if (payload.sensitiveMedia === true) {
        normalized.push(payload);
        continue;
      }
      const mediaUrls = resolveSendableOutboundReplyParts(payload).mediaUrls;
      if (!mediaUrls.some((mediaUrl) => shouldPreserveDisplayMediaUrl(payload, mediaUrl))) {
        normalized.push(await normalizeMediaPaths(payload));
        continue;
      }
      if (!mediaUrls.some((mediaUrl) => !shouldPreserveDisplayMediaUrl(payload, mediaUrl))) {
        normalized.push(payload);
        continue;
      }
      const mergedMediaUrls: string[] = [];
      const mergedAttachments: NonNullable<ReplyPayload["attachments"]> = [];
      const sourceUrls = new Map(getReplyPayloadMetadata(payload)?.replyMediaSourceUrls);
      const previousMediaFailures = getReplyPayloadMetadata(payload)?.assistantMediaFailures ?? [];
      const mediaFailures: ReplyMediaFailure[] = [...previousMediaFailures];
      const failureSources = new Map(
        getReplyPayloadMetadata(payload)?.assistantMediaFailureSources,
      );
      let text = payload.text;
      for (const { url: mediaUrl, attachment } of collectReplyMediaEntries(payload, mediaUrls)) {
        if (shouldPreserveDisplayMediaUrl(payload, mediaUrl)) {
          mergedMediaUrls.push(mediaUrl);
          mergedAttachments.push(attachment ?? {});
          continue;
        }
        const normalizedPayload = await normalizeMediaPaths(
          copyReplyPayloadMetadata(payload, {
            ...payload,
            text,
            mediaUrl,
            mediaUrls: [mediaUrl],
            attachments: attachment ? [attachment] : undefined,
          }),
        );
        const normalizedMediaUrls = resolveSendableOutboundReplyParts(normalizedPayload).mediaUrls;
        for (const [url, sources] of getReplyPayloadMetadata(normalizedPayload)
          ?.replyMediaSourceUrls ?? []) {
          sourceUrls.set(url, sources);
        }
        mediaFailures.push(
          ...(getReplyPayloadMetadata(normalizedPayload)?.assistantMediaFailures ?? []).slice(
            previousMediaFailures.length,
          ),
        );
        for (const [failure, source] of getReplyPayloadMetadata(normalizedPayload)
          ?.assistantMediaFailureSources ?? []) {
          failureSources.set(failure, source);
        }
        text = normalizedPayload.text;
        if (normalizedMediaUrls.length === 0) {
          continue;
        }
        mergedMediaUrls.push(...normalizedMediaUrls);
        mergedAttachments.push(
          ...(normalizedPayload.attachments ?? normalizedMediaUrls.map(() => ({}))),
        );
      }
      const merged = copyReplyPayloadMetadata(payload, {
        ...payload,
        text,
        mediaUrl: mergedMediaUrls[0],
        mediaUrls: mergedMediaUrls,
        attachments: mergedAttachments,
      });
      normalized.push(
        setReplyPayloadMetadata(merged, {
          replyMediaSourceUrls: sourceUrls,
          ...(mediaFailures.length > 0
            ? {
                assistantMediaFailures: mediaFailures,
                assistantMediaFailureSources: failureSources,
              }
            : {}),
        }),
      );
    }
    return normalized;
  });
}
