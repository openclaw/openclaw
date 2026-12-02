import { resolveAgentMainSessionKey } from "../../config/sessions/main-session.js";
import type { SessionEntryReadScope } from "../../config/sessions/session-accessor.types.js";
import { captureSessionEntryView } from "../../config/sessions/session-entry-view.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import {
  authorizeGatewaySessionCreation,
  operatorSessionCap,
  resolveGatewayOperatorRoleActor,
} from "../operator-role-policy.js";
import { registerOperatorStartedWork } from "../operator-started-work.js";
import {
  hasSessionReadAccessChanged,
  hiddenSessionNotFound,
  sharingIdentity,
} from "../session-sharing-policy.js";
import { captureSessionMutationRouting } from "../session-sharing-preparation.js";
import { prepareSessionSharing } from "../session-sharing-read.js";
import { prepareSessionSharingRead } from "../session-sharing-target-read.js";
import {
  createSessionListEntryFilter,
  SessionMutationAuthorizationChangedError,
} from "../session-sharing.js";
import { resolveSessionStoreIdentity } from "../session-store-key.js";
import { retainGatewaySessionEntryReadOnly } from "../session-utils-read-lifetime.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayClient, GatewayRequestHandlerOptions } from "./types.js";

/**
 * A session writer allowed to start sessions for the agent creates its main conversation with its
 * first turn and becomes its creator, so its absence discloses nothing. Every other missing key,
 * including main for an agent the caller's role excludes, stays indistinguishable from a hidden
 * one for narrow readers.
 */
export function isStartableMainSession(params: {
  cfg: OpenClawConfig;
  client: GatewayClient | null | undefined;
  sessionKey: string;
  agentId: string;
}): boolean {
  const { cfg, client, agentId } = params;
  if (
    !operatorScopeSatisfied("operator.sessions.write", client?.connect.scopes ?? []) ||
    authorizeGatewaySessionCreation({ cfg, client, agentId })
  ) {
    return false;
  }
  const canonicalKey = (sessionKey: string) =>
    resolveSessionStoreIdentity({ cfg, sessionKey, agentId }).canonicalKey;
  return (
    canonicalKey(params.sessionKey) === canonicalKey(resolveAgentMainSessionKey({ cfg, agentId }))
  );
}

/** Person-owned reads decide visibility once, then retain row generation and the store through I/O. */
export async function retainSessionScopedRead(
  options: GatewayRequestHandlerOptions,
  sessionKey: string,
  agentId: string,
  readOptions: {
    requireMaterialized?: boolean;
    /** Admit the caller's own not-yet-created main conversation despite requireMaterialized. */
    allowStartableMain?: boolean;
    allowMetadataChanges?: boolean;
    retain?: boolean;
    projection?: SessionEntryReadScope["projection"];
    entryMatches?: NonNullable<Parameters<typeof retainGatewaySessionEntryReadOnly>[2]>;
    prepared?: {
      cfg: OpenClawConfig;
      pending: ReturnType<typeof retainGatewaySessionEntryReadOnly>;
    };
  } = {},
) {
  const authority = readGatewayRequestMutationAuthority(options);
  const actor = resolveGatewayOperatorRoleActor(options.client);
  const profileId = sharingIdentity(options.client, actor)?.id;
  const operatorProfileId = actor?.kind === "operator" ? actor.profileId : undefined;
  const narrow = authority.sessionScope === "operator.sessions.read";
  const getConfig = options.context.getCommittedRuntimeConfig ?? options.context.getRuntimeConfig;
  const cfg = getConfig();
  // Canonical solo owner, admin and system exemptions keep their existing workspace access.
  const initialVisibility = createSessionListEntryFilter({
    client: options.client,
    cfg,
  });
  if (!readOptions.retain && !narrow && !initialVisibility) {
    return undefined;
  }
  const assertRoutingCurrent = captureSessionMutationRouting(cfg, undefined, [
    { sessionKey, agentId },
  ]);
  const borrowed = readOptions.prepared?.cfg === cfg ? readOptions.prepared.pending : undefined;
  const read = await (borrowed ??
    retainGatewaySessionEntryReadOnly(
      sessionKey,
      agentId,
      readOptions.entryMatches ??
        (readOptions.allowMetadataChanges
          ? (previous, current) => !hasSessionReadAccessChanged(previous, current)
          : undefined),
      cfg,
      { projection: readOptions.projection },
    ));
  let sharing: Awaited<ReturnType<typeof prepareSessionSharingRead>> | undefined;
  let work: ReturnType<typeof registerOperatorStartedWork> | undefined;
  const release = () => {
    work?.release();
    sharing?.release();
    if (!borrowed) {
      read.release();
    }
  };
  const assertCurrent = () => {
    work?.signal.throwIfAborted();
    authority.assertCurrent();
    assertRoutingCurrent(getConfig());
    if (!read.isCurrentAtResponse()) {
      throw new SessionMutationAuthorizationChangedError(hiddenSessionNotFound(sessionKey));
    }
  };
  try {
    if (
      operatorSessionCap(options.client, cfg) === "invited" ||
      prepareSessionSharing({ cfg, client: options.client }).invitedAccessCeiling
    ) {
      sharing = await prepareSessionSharingRead({ cfg, sessionKey, agentId });
    }
    const facts = sharing?.readCurrent(cfg);
    const visible = createSessionListEntryFilter({
      client: options.client,
      cfg,
      membership: facts?.membership,
    });
    if (
      (narrow && !operatorProfileId) ||
      (narrow &&
        !operatorScopeSatisfied("operator.sessions.read", options.client?.connect.scopes ?? [])) ||
      (readOptions.requireMaterialized &&
        !read.entry?.sessionId &&
        !(
          readOptions.allowStartableMain &&
          !read.entry &&
          isStartableMainSession({ cfg, client: options.client, sessionKey, agentId })
        )) ||
      (read.entry && visible?.(read.legacyKey ?? read.canonicalKey, read.entry) === false)
    ) {
      throw new SessionMutationAuthorizationChangedError(hiddenSessionNotFound(sessionKey));
    }
    if (profileId && read.entry?.sessionId) {
      work = registerOperatorStartedWork({
        resolveGatewayContext: options.context.resolveGatewayContext,
        profileId,
        gatewayAccessGrant: options.client?.internal?.operatorAccessAuthority?.gatewayAccessGrant,
        sessionRead: {
          scopes: options.client?.connect.scopes ?? [],
          principalKind: options.client?.internal?.openclawIdPrincipal?.kind,
        },
        session: {
          ...chatRef({
            agentId: read.agentId,
            storePath: read.readSource?.path ?? read.storePath,
            sessionKey: read.canonicalKey,
          }),
          sessionId: read.entry.sessionId,
        },
      });
    }
    assertCurrent();
    return {
      assertCurrent,
      release,
      prepared: read,
      isInvitedWorkspaceTarget: (target: {
        agentId: string;
        canonicalKey: string;
        entry?: { sessionId?: string };
      }) => {
        return Boolean(
          profileId &&
          facts?.membership.has(profileId) &&
          facts.target?.agentId === target.agentId &&
          facts.target.canonicalKey === target.canonicalKey &&
          captureSessionEntryView(facts.target.entry, ["sessionId"]).matches(target.entry),
        );
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
