import { isPassThroughRemoteMediaSource } from "@openclaw/media-core/media-source-url";
import { isAudioFileName } from "@openclaw/media-core/mime";
import { isCloudWorkerPlacementState } from "../../../packages/gateway-protocol/src/schema/session-placement-state.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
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
import { isInternalMessageChannel } from "../../utils/message-channel.js";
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
  | "GatewayClientScopes"
  | "TurnGrant"
>;

type WebchatReplyMediaScope = {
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
  const messageProvider = requester?.Surface ?? requester?.Provider;
  // The admitted turn's grant is the authority its own tools run under; a narrowed
  // continuation can differ from the connection's original scopes.
  const admittedOwner =
    requester?.TurnGrant !== undefined
      ? requester.TurnGrant.owner
      : requester?.GatewayClientScopes?.includes("operator.admin") === true;
  return {
    requesterSenderId: requester?.SenderId,
    requesterSenderName: requester?.SenderName,
    requesterSenderUsername: requester?.SenderUsername,
    requesterSenderE164: requester?.SenderE164,
    groupChannel: requester?.GroupChannel,
    groupSpace: requester?.GroupSpace,
    messageProvider,
    // The Control UI opens agent:main:main by default, whose key carries no channel
    // segment; keep the surface the client authenticated so the owner check does not
    // depend on reconstructing it from the session key.
    requesterSurface: messageProvider,
    // An admitted owner turn on the internal surface skips the toolsBySender overlay
    // its own tools already skip. Every other requester keeps the sender policy.
    senderIsOwner: isInternalMessageChannel(messageProvider) && admittedOwner === true,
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
      entry?.permissionMode,
      entry?.execNode,
      entry?.repositoryWorkspaceId,
      workspace.remote,
      workspace.workspaceDir,
      resolveWebchatReplyWorkspaceOnly(scope),
    ]),
  };
}

/** Retain one policy snapshot for both prepared reads and their live custody checks. */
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

/** Keep the selected media policy current through the session writer's receipts. */
export async function captureWebchatReplyMediaScope(
  params: Omit<WebchatReplyMediaScope, "sessionEntry"> & {
    sessionKey: string;
    sessionLoadOptions?: Parameters<typeof loadIncognitoGatewaySessionEntryReadOnly>[1];
  },
) {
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
          { ...params, sessionEntry: entry },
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
    const sessionEntry = loaded.entry;
    const scope = { ...params, sessionEntry, readSource: loaded.capturedReadSource };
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
  logGateway?: Pick<GatewayRequestContext["logGateway"], "warn">;
};

type WebchatReplyContent = Awaited<ReturnType<typeof buildAssistantReplyContentFromInputs>> & {
  mediaMessage: Awaited<ReturnType<typeof buildWebchatAssistantMessageFromReplyPayloads>>;
  broadcastContent: Awaited<
    ReturnType<typeof buildAssistantReplyContentFromInputs>
  >["assistantContent"];
  managedMediaPrepareFailed: boolean;
};

/** Keep normalization and grouped content preparation inside one media custody scope. */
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
  // Finalization can await transcript reads after capture while a writer publishes.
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
  // Placement can be remote before any workspace metadata has been published.
  const remote = Boolean(
    entry?.execNode ||
    entry?.deviceFolder ||
    entry?.repositoryWorkspaceId ||
    isCloudWorkerPlacementState(placement?.state),
  );
  return {
    remote,
    workspaceDir:
      !remote && entry
        ? (entry.sessionRoot ??
          resolveSessionWorkspaceRoots(params.cfg, params.agentId, entry).root)
        : resolveAgentWorkspaceDir(params.cfg, params.agentId),
  };
}

function resolveWebchatReplyWorkspaceOnly(params: WebchatReplyMediaScope): boolean {
  const mode = params.sessionEntry?.permissionMode;
  return mode
    ? resolveSessionPermissionCoreToolPolicy({ mode }).workspaceOnly
    : resolveEffectiveToolFsWorkspaceOnly(params);
}

/** Trusted audio bypasses staging, but its reader must use the same session workspace. */
export function getWebchatReplyMediaLocalRoots(
  params: Awaited<ReturnType<typeof captureWebchatReplyMediaScope>> & { storePath?: string },
): readonly string[] {
  const { remote, workspaceDir } = params.workspace;
  if (remote) {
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
  // Trusted audio keeps its playback path and size cap; the reader still enforces local roots.
  return (
    mediaUrl.trim().toLowerCase().startsWith("data:") ||
    (isAudioFileName(mediaUrl) &&
      (isPassThroughRemoteMediaSource(mediaUrl) || payload.trustedLocalMedia === true))
  );
}

/** Normalize reply media paths for webchat display without leaking sensitive media. */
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
    const { remote, workspaceDir } = params.workspace;
    if (!workspaceDir) {
      return params.payloads;
    }
    const assertCurrent = captureChannelReadAuthority();
    const { createReplyMediaPathNormalizer } =
      await import("../../auto-reply/reply/reply-media-paths.js");
    assertCurrent?.();
    const workspaceOnly = resolveWebchatReplyWorkspaceOnly(params);
    const normalizeMediaPaths = createReplyMediaPathNormalizer(
      {
        cfg: params.cfg,
        sessionKey: params.sessionKey,
        agentId: params.agentId,
        workspaceDir,
        sessionWorkspaceDir: workspaceOnly && !remote ? workspaceDir : undefined,
        workspaceOnly,
        allowHostWorkspace: !remote,
        accountId: params.accountId,
        ...resolveRequesterPolicyContext(params.requesterContext),
        localMediaMaxBytes: WEBCHAT_LOCAL_MEDIA_MAX_BYTES,
      },
      params.readSource,
    );
    const normalized: ReplyPayload[] = [];
    for (const payload of params.payloads) {
      if (payload.sensitiveMedia === true) {
        // Suppressed media must not be copied into managed outbound storage for display.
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
          ...(mediaFailures.length > 0 ? { assistantMediaFailures: mediaFailures } : {}),
        }),
      );
    }
    return normalized;
  });
}
