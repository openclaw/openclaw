import {
  GATEWAY_OWNER_PROFILE_ID,
  type SessionCatalogHost,
  type SessionCatalogSession,
} from "../../../packages/gateway-protocol/src/index.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type {
  SessionCatalogListProviderParams,
  SessionCatalogProvider,
} from "../../plugins/session-catalog.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import {
  hasMultipleResidentSessionSharingIdentities,
  readResidentUserProfileAliases,
} from "../../state/user-profile-list.js";
import { ADMIN_SCOPE, authorizeOperatorScopesForRequiredScope } from "../method-scopes.js";
import { operatorSessionCap, resolveGatewayOperatorRoleActor } from "../operator-role-policy.js";
import { prepareSessionCreatorProfile } from "../session-creator.js";
import { requireSessionRowProjection } from "../session-row-projection-access.js";
import { sharingIdentity } from "../session-sharing-policy.js";
import { resolveSessionSharingRole, resolveSessionSharingTargetAsync } from "../session-sharing.js";
import {
  createSessionCatalogRequestEntrySnapshot,
  selectSessionCatalogEntryKeys,
} from "./session-catalog-entry-snapshot.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

type SessionCatalogVisibility = { cacheKey: string } & (
  | { kind: "unrestricted" }
  | { kind: "restricted-unprofiled" }
  | {
      kind: "restricted-owner";
      others: "none" | undefined;
      isCreator: ReturnType<typeof prepareSessionCreatorProfile>;
    }
  | {
      kind: "restricted-shared";
      others: "view" | "suggest" | "write";
      isCreator: ReturnType<typeof prepareSessionCreatorProfile>;
    }
  | {
      kind: "restricted-invited";
      others: "invited";
      profileId: string;
      isCreator: ReturnType<typeof prepareSessionCreatorProfile>;
    }
);

export function resolveSessionCatalogVisibility(
  client: GatewayClient | null,
  config: OpenClawConfig,
): SessionCatalogVisibility {
  const scopes = client?.connect.scopes ?? [];
  const admin = authorizeOperatorScopesForRequiredScope(ADMIN_SCOPE, scopes).allowed;
  const multipleIdentities = !admin && hasMultipleResidentSessionSharingIdentities();
  const attachedProfileId = client?.authenticatedUserProfile?.profileId;
  const profileId = attachedProfileId === GATEWAY_OWNER_PROFILE_ID ? undefined : attachedProfileId;
  const others = admin ? undefined : operatorSessionCap(client, config);
  const profileAliases = profileId ? readResidentUserProfileAliases(profileId) : undefined;
  const cacheKey = JSON.stringify({
    admin,
    multipleIdentities,
    profileId: profileId ?? null,
    profileAliases: profileAliases ? [...profileAliases].toSorted() : [],
    others: others ?? null,
  });
  if (admin || (!multipleIdentities && !others)) {
    return { cacheKey, kind: "unrestricted" };
  }
  if (!profileId) {
    return { cacheKey, kind: "restricted-unprofiled" };
  }
  // The cache key and this synchronous publication use the same identity facts.
  const isCreator = prepareSessionCreatorProfile(profileId, profileAliases);
  if (others === "invited") {
    return { cacheKey, kind: "restricted-invited", others, profileId, isCreator };
  }
  return others && others !== "none"
    ? { cacheKey, kind: "restricted-shared", others, isCreator }
    : { cacheKey, kind: "restricted-owner", others, isCreator };
}

export function isPublishedCatalogVisible(visibility: SessionCatalogVisibility): boolean {
  // No role cap keeps adopted catalogs owner-only, but does not restrict publications.
  return (
    visibility.kind === "unrestricted" ||
    visibility.kind === "restricted-shared" ||
    (visibility.kind === "restricted-owner" && visibility.others === undefined)
  );
}

function visibleCatalogSessionEntry(params: {
  session: SessionCatalogSession;
  requestEntries: ReturnType<typeof createSessionCatalogRequestEntrySnapshot>;
  visibility: Extract<
    SessionCatalogVisibility,
    { kind: "restricted-shared" | "restricted-owner" | "restricted-invited" }
  >;
}): SessionEntry | undefined {
  const sessionKey = params.session.sessionKey;
  if (!params.session.createdActor?.id || !sessionKey || isIncognitoSessionKey(sessionKey)) {
    return undefined;
  }
  const entry = params.requestEntries.entryForSession(sessionKey);
  // Provider rows omit privacy flags; only the request-owned canonical session snapshot can
  // prove a foreign adopted thread is neither a draft nor incognito.
  return entry !== undefined &&
    entry.incognito !== true &&
    (params.visibility.isCreator(entry.createdActor) ||
      (entry.visibility !== "draft" &&
        (params.visibility.kind === "restricted-shared" ||
          (params.visibility.kind === "restricted-invited" &&
            params.requestEntries.isMember(sessionKey, params.visibility.profileId)))))
    ? entry
    : undefined;
}

export function filterSessionCatalogHost(
  host: SessionCatalogHost,
  visibility: SessionCatalogVisibility,
  params: {
    audience?: SessionCatalogProvider["audience"];
    requestEntries: ReturnType<typeof createSessionCatalogRequestEntrySnapshot>;
  },
): SessionCatalogHost {
  if (visibility.kind === "unrestricted" || params.audience === "gateway-operators") {
    return host;
  }
  if (params.audience === "session-viewers") {
    return isPublishedCatalogVisible(visibility) ? host : { ...host, sessions: [] };
  }
  if (visibility.kind === "restricted-unprofiled") {
    return { ...host, sessions: [] };
  }
  return {
    ...host,
    sessions: host.sessions.filter(
      (session) => visibleCatalogSessionEntry({ ...params, session, visibility }) !== undefined,
    ),
  };
}

export type SessionCatalogThreadVisibility = {
  visibility: SessionCatalogVisibility;
  source?: { sessionKey: string; entry: SessionEntry };
};

export async function resolveSessionCatalogThreadVisibility(params: {
  access: "read" | "mutate";
  allowProcessHomeFallback: boolean;
  audience?: SessionCatalogProvider["audience"];
  client: GatewayClient | null;
  context: GatewayRequestContext;
  fallbackAgentId: string;
  hostId: string;
  list: SessionCatalogProvider["list"];
  listNodes: NonNullable<SessionCatalogListProviderParams["listNodes"]>;
  sourceHomeId?: string;
  threadId: string;
}): Promise<SessionCatalogThreadVisibility | null> {
  const projection = requireSessionRowProjection(params.context);
  while (projection.needsSelectionPreparation()) {
    await projection.prepareSelection();
  }
  await projection.prepareMembership();
  let config = params.context.getRuntimeConfig();
  let visibility = resolveSessionCatalogVisibility(params.client, config);
  if (visibility.kind === "unrestricted") {
    return { visibility };
  }
  if (params.audience === "session-viewers" && params.access === "read") {
    return isPublishedCatalogVisible(visibility) ? { visibility } : null;
  }
  if (visibility.kind === "restricted-unprofiled" && params.audience !== "gateway-operators") {
    return null;
  }
  const planningEntries = createSessionCatalogRequestEntrySnapshot({
    cfg: config,
    fallbackAgentId: params.fallbackAgentId,
    projection,
  });
  planningEntries.freeze();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  while (true) {
    const hosts = await params.list({
      agentId: params.fallbackAgentId,
      allowProcessHomeFallback: params.allowProcessHomeFallback,
      hostIds: [params.hostId],
      ...(cursor ? { cursors: { [params.hostId]: cursor } } : {}),
      sessionEntries: planningEntries.sessionEntries,
      listNodes: params.listNodes,
    });
    const host = hosts.find((candidate) => candidate.hostId === params.hostId);
    if (!host) {
      return null;
    }
    // Providers may populate planning entries before awaiting IO. Re-read privacy and caller
    // policy after enumeration, before granting read or mutation authority.
    while (projection.needsSelectionPreparation()) {
      await projection.prepareSelection();
    }
    await projection.prepareMembership();
    config = params.context.getRuntimeConfig();
    visibility = resolveSessionCatalogVisibility(params.client, config);
    if (visibility.kind === "unrestricted") {
      return { visibility };
    }
    if (visibility.kind === "restricted-unprofiled" && params.audience !== "gateway-operators") {
      return null;
    }
    const requestEntries = createSessionCatalogRequestEntrySnapshot({
      cfg: config,
      fallbackAgentId: params.fallbackAgentId,
      projection,
      selection: selectSessionCatalogEntryKeys(
        config,
        params.fallbackAgentId,
        host.sessions.flatMap(({ sessionKey }) => (sessionKey ? [sessionKey] : [])),
      ),
    });
    const instances = new Map();
    planningEntries.captureHostInstances(host, instances);
    const projected = requestEntries.projectHostSessions(host, instances, params.audience);
    const session = projected.sessions.find(
      (candidate) =>
        candidate.threadId === params.threadId &&
        (!params.sourceHomeId || candidate.sourceHomeId === params.sourceHomeId),
    );
    if (session) {
      // Gateway-hosted catalogs already live inside this Gateway's trust domain.
      // Method scopes and creation policy remain the read/mutation authority.
      if (params.audience === "gateway-operators") {
        return { visibility };
      }
      if (visibility.kind === "restricted-unprofiled") {
        return null;
      }
      const visibleEntry = visibleCatalogSessionEntry({
        session,
        requestEntries,
        visibility,
      });
      if (!visibleEntry || !session.sessionKey) {
        return null;
      }
      if (
        params.access === "read" ||
        visibility.kind === "restricted-owner" ||
        visibility.others === "write" ||
        visibility.isCreator(visibleEntry.createdActor)
      ) {
        return { visibility, source: { sessionKey: session.sessionKey, entry: visibleEntry } };
      }
      const target = await resolveSessionSharingTargetAsync({
        cfg: config,
        sessionKey: session.sessionKey,
      });
      const identity = sharingIdentity(
        params.client,
        resolveGatewayOperatorRoleActor(params.client),
      );
      return target !== null &&
        resolveSessionSharingRole({
          cfg: params.context.getRuntimeConfig(),
          client: params.client,
          target,
          isMember: Boolean(
            identity && projection.hasMembership(target.storePath, target.storeKey, identity.id),
          ),
        }) === "member"
        ? { visibility, source: { sessionKey: target.canonicalKey, entry: visibleEntry } }
        : null;
    }
    const nextCursor = host.nextCursor;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      return null;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
}
