import { bufferToBlobPart } from "openclaw/plugin-sdk/blob-runtime";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { responseWithRelease } from "openclaw/plugin-sdk/fetch-runtime";
import {
  createProviderHttpError,
  readProviderJsonResponse,
} from "openclaw/plugin-sdk/provider-http";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { resolveGraphOrigin } from "./attachments/shared.js";
import type { MSTeamsAccessTokenProvider } from "./attachments/types.js";
import type { MSTeamsSdkCloudOptions } from "./cloud.js";
import type { StoredConversationReference } from "./conversation-store.js";
import {
  resolveMSTeamsSharePointUploadTimeoutMs,
  withMSTeamsAbortableRequestTimeout,
  withMSTeamsRequestDeadline,
} from "./request-timeout.js";
import { getMSTeamsTeamDetailsWithReference } from "./sdk-proactive.js";
import type { MSTeamsApp } from "./sdk.js";
import { assertMSTeamsSendHandoff, type MSTeamsSendHandoff } from "./send-handoff.js";
import { resolveTeamGroupId } from "./team-identity.js";
import { buildUserAgent } from "./user-agent.js";

const GRAPH_SCOPE = "https://graph.microsoft.com";

const teamSiteIds = new Map<string, string>();
const channelDriveIds = new Map<string, string>();
const TEAM_SITE_CACHE_MAX_ENTRIES = 500;

/**
 * Where a Teams file send stores its upload. A site's default library gets a sharing link; a
 * private or shared channel's own library gets none, so the file inherits the permissions of its
 * destination folder in that library.
 */
export type MSTeamsSharePointDrive =
  | { siteId: string; driveId?: undefined }
  | { driveId: string; siteId?: undefined };

function sharePointDrivePath(drive: MSTeamsSharePointDrive): string {
  return drive.driveId !== undefined
    ? `/drives/${encodeURIComponent(drive.driveId)}`
    : `/sites/${drive.siteId}/drive`;
}

export async function resolveMSTeamsSharePointDrive(
  params: {
    siteId?: string;
    accountId?: string | null;
    app: MSTeamsApp;
    conversationRef: StoredConversationReference;
    tokenProvider: MSTeamsAccessTokenProvider;
    serviceUrlBoundary?: MSTeamsSdkCloudOptions;
  } & MSTeamsSendHandoff,
): Promise<MSTeamsSharePointDrive> {
  if (params.siteId !== undefined) {
    const siteId = params.siteId.trim();
    if (!siteId) {
      throw new Error("channels.msteams.sharePointSiteId must not be blank");
    }
    return { siteId };
  }
  const ref = params.conversationRef;
  const conversation = ref.conversation;
  const conversationId = conversation?.id;
  if (
    conversation?.conversationType?.toLowerCase() !== "channel" ||
    !conversationId ||
    !ref.teamId
  ) {
    throw new Error(
      "channels.msteams.sharePointSiteId is required to send files to group chats or channels",
    );
  }
  assertMSTeamsSendHandoff(params);
  const teamId = await resolveTeamGroupId({
    conversationTeamId: ref.teamId,
    getTeamDetails: (conversationTeamId) =>
      getMSTeamsTeamDetailsWithReference(
        params.app,
        { ...ref, conversation: { ...conversation, id: conversationId } },
        conversationTeamId,
        params,
      ),
  });
  if (!teamId) {
    throw new Error("Unable to resolve the Teams group; set channels.msteams.sharePointSiteId");
  }
  const channelId = conversationId.split(";")[0] ?? conversationId;
  const channelPath = `/teams/${encodeURIComponent(teamId)}/channels/${encodeURIComponent(channelId)}`;
  const channel = await requestSharePointJson<{ membershipType?: string }>(params, {
    path: `${channelPath}?$select=membershipType`,
    error: "Get Teams channel failed; verify the existing ChannelSettings.Read.Group RSC grant",
    label: "msteams.graph-upload.channel",
  });
  const scope = [
    params.accountId ?? "default",
    ref.tenantId ?? conversation.tenantId,
    (ref.agent ?? ref.bot)?.id,
    teamId,
  ];
  if (channel.membershipType !== "standard") {
    const driveId = await resolveChannelDriveId({
      ...params,
      cacheKey: JSON.stringify([...scope, channelId]),
      channelPath,
    });
    return { driveId };
  }
  const cacheKey = JSON.stringify(scope);
  const cached = teamSiteIds.get(cacheKey);
  if (cached) {
    return { siteId: cached };
  }
  const site = await requestSharePointJson<{ id?: string }>(params, {
    path: `/groups/${encodeURIComponent(teamId)}/sites/root`,
    error: "Resolve Teams SharePoint site failed",
    label: "msteams.graph-upload.teamSite",
  });
  if (!site.id?.trim()) {
    throw new Error(
      "Teams SharePoint site response missing id; set channels.msteams.sharePointSiteId",
    );
  }
  teamSiteIds.set(cacheKey, site.id);
  pruneMapToMaxSize(teamSiteIds, TEAM_SITE_CACHE_MAX_ENTRIES);
  return { siteId: site.id };
}

async function resolveChannelDriveId(
  params: {
    cacheKey: string;
    channelPath: string;
    tokenProvider: MSTeamsAccessTokenProvider;
  } & MSTeamsSendHandoff,
): Promise<string> {
  const cached = channelDriveIds.get(params.cacheKey);
  if (cached) {
    return cached;
  }
  const folder = await requestSharePointJson<{
    id?: string;
    parentReference?: { driveId?: string };
  }>(params, {
    path: `${params.channelPath}/filesFolder`,
    error: (res) =>
      `Resolve Teams channel files folder failed; ${
        res.status === 403
          ? "grant the app admin-consented Sites.ReadWrite.All"
          : "check that the channel's Files tab opens in Teams"
      }, and for a shared channel send from the team that hosts it`,
    label: "msteams.graph-upload.channelFilesFolder",
  });
  const driveId = folder.parentReference?.driveId?.trim();
  if (!folder.id?.trim() || !driveId) {
    throw new Error(
      "Microsoft Graph returned no usable Files folder for this Teams channel (missing id or driveId), " +
        "so the file was not sent. Check that the channel's Files tab opens in Teams; " +
        "for a shared channel, send from the team that hosts it.",
    );
  }
  channelDriveIds.set(params.cacheKey, driveId);
  pruneMapToMaxSize(channelDriveIds, TEAM_SITE_CACHE_MAX_ENTRIES);
  return driveId;
}

const SHAREPOINT_REQUEST_TIMEOUT_LABEL = "MS Teams SharePoint request";
const SHAREPOINT_UPLOAD_TIMEOUT_LABEL = "MS Teams SharePoint upload";
const GRAPH_TOKEN_TIMEOUT_LABEL = "MS Teams Graph token acquisition";

async function requestSharePointJson<T>(
  params: {
    tokenProvider: MSTeamsAccessTokenProvider;
  } & MSTeamsSendHandoff,
  request: {
    path: string;
    beta?: boolean;
    init?: () => Pick<RequestInit, "method" | "body"> & { headers?: Record<string, string> };
    label: string;
    error: string | ((response: Response) => string);
    timeoutMs?: number;
  },
): Promise<T> {
  return await withMSTeamsAbortableRequestTimeout({
    label:
      request.timeoutMs !== undefined
        ? SHAREPOINT_UPLOAD_TIMEOUT_LABEL
        : SHAREPOINT_REQUEST_TIMEOUT_LABEL,
    timeoutMs: request.timeoutMs,
    work: async (signal) => {
      assertMSTeamsSendHandoff(params);
      const token = await withMSTeamsRequestDeadline({
        label: GRAPH_TOKEN_TIMEOUT_LABEL,
        work: () => params.tokenProvider.getAccessToken(GRAPH_SCOPE),
      });
      assertMSTeamsSendHandoff(params);
      const init = request.init?.();
      const { response, release } = await fetchWithSsrFGuard({
        url: `${resolveGraphOrigin(params.tokenProvider)}/${request.beta ? "beta" : "v1.0"}${request.path}`,
        init: {
          ...init,
          headers: {
            "User-Agent": buildUserAgent(),
            Authorization: `Bearer ${token}`,
            ...init?.headers,
          },
          signal,
        },
        mode: "trusted_env_proxy",
        beforeRequest: () => assertMSTeamsSendHandoff(params),
        maxRedirects: 20,
        allowCrossOriginUnsafeRedirectReplay: true,
        auditContext: "msteams.graph-upload",
      });
      const res = responseWithRelease(response, release);
      if (!res.ok) {
        throw await createProviderHttpError(
          res,
          typeof request.error === "string" ? request.error : request.error(res),
        );
      }
      return await readProviderJsonResponse<T>(res, request.label, {
        chunkTimeoutMs: request.timeoutMs,
      });
    },
  });
}

export interface DriveItemProperties {
  eTag: string;
  webDavUrl: string;
  name: string;
}

export async function getDriveItemProperties(
  params: {
    itemId: string;
    tokenProvider: MSTeamsAccessTokenProvider;
  } & MSTeamsSharePointDrive &
    MSTeamsSendHandoff,
): Promise<DriveItemProperties> {
  const data = await requestSharePointJson<Partial<DriveItemProperties>>(params, {
    path: `${sharePointDrivePath(params)}/items/${params.itemId}?$select=eTag,webDavUrl,name`,
    error: "Get driveItem properties failed",
    label: "msteams.graph-upload.getDriveItemProperties",
  });

  if (!data.eTag || !data.webDavUrl || !data.name) {
    throw new Error("DriveItem response missing required properties (eTag, webDavUrl, or name)");
  }

  return {
    eTag: data.eTag,
    webDavUrl: data.webDavUrl,
    name: data.name,
  };
}

export async function uploadAndShareSharePoint(
  params: {
    buffer: Buffer;
    filename: string;
    contentType?: string;
    tokenProvider: MSTeamsAccessTokenProvider;
    chatId?: string;
    usePerUserSharing?: boolean;
  } & MSTeamsSharePointDrive &
    MSTeamsSendHandoff,
) {
  const uploadPath = `/OpenClawShared/${encodeURIComponent(params.filename)}`;
  const timeoutMs = resolveMSTeamsSharePointUploadTimeoutMs(params.buffer.length);
  const data = await requestSharePointJson<{ id?: string }>(params, {
    path: `${sharePointDrivePath(params)}/root:${uploadPath}:/content?@microsoft.graph.conflictBehavior=rename`,
    timeoutMs,
    init: () => ({
      method: "PUT",
      headers: { "Content-Type": params.contentType ?? "application/octet-stream" },
      body: new Blob([bufferToBlobPart(params.buffer)]),
    }),
    error: "SharePoint upload failed",
    label: "msteams.graph-upload.uploadSharePointFile",
  });
  if (!data.id) {
    throw new Error("SharePoint upload response missing required fields");
  }
  const itemId = data.id;
  if (params.driveId !== undefined) {
    // The file inherits the channel library's folder permissions; a link would widen them.
    return { itemId };
  }

  let recipientObjectIds: string[] | undefined;

  if (params.usePerUserSharing && params.chatId) {
    const members = await requestSharePointJson<{ value?: Array<{ userId?: string }> }>(params, {
      path: `/chats/${params.chatId}/members`,
      error: (res) =>
        res.status === 403
          ? "Get chat members failed; verify Graph chat-member permissions and tenant access policies"
          : "Get chat members failed",
      label: "msteams.graph-upload.getChatMembers",
    });
    recipientObjectIds = (members.value ?? []).flatMap((member) =>
      member.userId ? [member.userId] : [],
    );
    if (recipientObjectIds.length === 0) {
      throw new Error("MS Teams chat member lookup returned no recipients");
    }
  }

  const body: Record<string, unknown> = {
    type: "view",
    scope: recipientObjectIds ? "users" : "organization",
  };
  if (recipientObjectIds) {
    body.recipients = recipientObjectIds.map((id) => ({ objectId: id }));
  }
  await requestSharePointJson<unknown>(params, {
    path: `${sharePointDrivePath(params)}/items/${itemId}/createLink`,
    beta: Boolean(recipientObjectIds),
    init: () => ({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    error: "Create SharePoint sharing link failed",
    label: "msteams.graph-upload.createSharePointSharingLink",
  });

  return { itemId };
}
