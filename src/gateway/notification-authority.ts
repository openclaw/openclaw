// Shared per-recipient authority for notification destinations. Every destination
// rechecks each recipient here, against current session facts, before it sends.
import { sleepWithAbort } from "@openclaw/retry";
import { buildControlUiSessionPath } from "@openclaw/session-url-contract";
import type { NotificationSessionScope } from "../../packages/gateway-protocol/src/schema/push.js";
import { resolveAgentIdentity } from "../agents/identity.js";
import { sessionCreatorProfileId } from "../config/sessions/session-entry-provenance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeWebPushDisplayLabel } from "../infra/push-web-preferences.js";
import type { NotificationIntent } from "./notification-intent.js";
import type { GatewayClient } from "./server-methods/types.js";
import {
  projectSessionOwner,
  projectSessionPersonalProfileIds,
  projectSessionProfileInvolvements,
  projectSessionRelatedProfileIds,
  type SessionActorProfileIdentity,
} from "./session-identity-projection.js";
import type { SessionRowProjection } from "./session-row-projection.js";
import type { PreparedSessionMutationFacts } from "./session-sharing-policy.js";
import {
  prepareSessionMutationFacts,
  SessionMutationFactsUnavailableError,
  type SessionFactsRead,
} from "./session-sharing-preparation.js";
import { prepareProjectedSessionSharing } from "./session-sharing-read.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";

/** Session facts read once per authority snapshot and shared by every recipient in it. */
export type NotificationAuthoritySnapshot = {
  cfg: OpenClawConfig;
  sessions: Map<string, PreparedSessionMutationFacts>;
};

export type NotificationSessionFacts = {
  /** Reads current facts for one synchronous authority snapshot. */
  read: (cfg: OpenClawConfig) => Map<string, PreparedSessionMutationFacts>;
  /**
   * Joins the producer's publication and in-flight session writes. Destinations await it
   * immediately before their final synchronous check; undefined when neither applies.
   */
  publication: (prepare?: () => Promise<void>) => (() => Promise<void>) | undefined;
};

const SESSION_FACTS_RETRY_DELAY_MS = 50;

async function withPreparedNotificationSessionFacts<T>(
  params: {
    getRuntimeConfig: () => OpenClawConfig;
    sessionKeys?: readonly string[];
    agentId?: string;
  },
  run: (facts: NotificationSessionFacts) => Promise<T>,
): Promise<T> {
  const sessions = new Map<string, SessionFactsRead<PreparedSessionMutationFacts>>();
  try {
    for (const sessionKey of new Set(params.sessionKeys)) {
      const cfg = params.getRuntimeConfig();
      const { agentId } = resolveSessionStoreIdentity({
        cfg,
        sessionKey,
        agentId: params.agentId,
      });
      sessions.set(
        sessionKey,
        await prepareSessionMutationFacts({ cfg, sessionKey, agentId, allowMissing: true }),
      );
    }
    return await run({
      read: (cfg) => new Map([...sessions].map(([key, facts]) => [key, facts.readCurrent(cfg)])),
      publication: (prepare) =>
        sessions.size > 0
          ? async () => {
              if (prepare) {
                await prepare();
              }
              // Session writes can begin while recipients load; join their publication before
              // the final synchronous access check, without retaining facts through provider I/O.
              await Promise.all(
                [...sessions.values()].flatMap((facts) => facts.prepareRead() ?? []),
              );
            }
          : prepare,
    });
  } finally {
    for (const facts of sessions.values()) {
      facts.release();
    }
  }
}

/** Holds session facts for the intent's sessions until `run` settles. */
export async function withNotificationSessionFacts<T>(
  params: {
    getRuntimeConfig: () => OpenClawConfig;
    sessionKeys?: readonly string[];
    agentId?: string;
    /** Completion delivery gets one bounded reacquisition before it records a terminal result. */
    retryUnavailableOnce?: boolean;
  },
  run: (facts: NotificationSessionFacts) => Promise<T>,
): Promise<T> {
  try {
    return await withPreparedNotificationSessionFacts(params, run);
  } catch (error) {
    if (!(error instanceof SessionMutationFactsUnavailableError) || !params.retryUnavailableOnce) {
      throw error;
    }
    await sleepWithAbort(SESSION_FACTS_RETRY_DELAY_MS);
    return await withPreparedNotificationSessionFacts(params, run);
  }
}

/** Session sharing access for one recipient, from one authority snapshot. */
function notificationSessionAccess(snapshot: NotificationAuthoritySnapshot, client: GatewayClient) {
  return {
    sharing: prepareProjectedSessionSharing({
      cfg: snapshot.cfg,
      client,
      isMember: (target, identity) =>
        [...snapshot.sessions.values()].some(
          (facts) => facts.target === target && facts.membership.has(identity),
        ),
    }),
    target: (sessionKey: string) => snapshot.sessions.get(sessionKey)?.target ?? null,
  };
}

/**
 * The per-recipient recheck. `client` must carry the recipient's current authority,
 * resolved with the intent's required and visibility scopes.
 */
export function canNotificationRecipientReceive(
  intent: NotificationIntent,
  snapshot: NotificationAuthoritySnapshot,
  client: GatewayClient,
): boolean {
  return intent.canReceive({
    cfg: snapshot.cfg,
    client,
    sessionAccess: () => notificationSessionAccess(snapshot, client),
  });
}

/** The targeted recipient's current profile id; undefined once that profile no longer resolves. */
export function currentNotificationRecipientProfileId(
  intent: NotificationIntent,
  profiles:
    | { readCurrentIdentity: (profileId: string) => { profileId: string } | null | undefined }
    | undefined,
): string | undefined {
  return intent.recipient
    ? profiles?.readCurrentIdentity(intent.recipient.profileId)?.profileId
    : undefined;
}

/** Control UI path without a leading slash; undefined when a targeted intent has no session to open. */
export function resolveNotificationPath(
  intent: NotificationIntent,
  cfg: OpenClawConfig,
): string | undefined {
  if (intent.path) {
    return intent.path;
  }
  const sessionKey = intent.sessionKeys[0];
  const sessionPath = sessionKey
    ? buildControlUiSessionPath({
        namespace: "chat",
        sessionKey,
        fallbackAgentId: intent.agentId,
        mainKey: cfg.session?.mainKey,
        exactKey: true,
      })
    : undefined;
  if (intent.recipient && !sessionPath) {
    return undefined;
  }
  return sessionPath?.slice(1) ?? "sessions";
}

/** The intent agent's sanitized display name, falling back to its id; none for account-wide alerts. */
export function readNotificationAgentName(
  intent: NotificationIntent,
  cfg: OpenClawConfig,
): string | undefined {
  if (intent.accountWide || !intent.agentId) {
    return undefined;
  }
  return (
    normalizeWebPushDisplayLabel(resolveAgentIdentity(cfg, intent.agentId)?.name) ??
    normalizeWebPushDisplayLabel(intent.agentId)
  );
}

/**
 * True when a recipient's session scope lets a session-scoped intent through. "Sessions
 * involving me" is the sidebar's "Involving me" filter for the recipient's current profile:
 * sessions they own, prompted or were mentioned in, honoring their personal hide or show.
 */
export function isNotificationSessionInScope(params: {
  intent: NotificationIntent;
  snapshot: NotificationAuthoritySnapshot;
  /** The recipient's current profile; a recipient without one is involved in nothing. */
  profileId: string | null;
  scope: NotificationSessionScope;
  /** Maps a stored profile id, which may predate a merge, to the current profile id. */
  readProfileId: (id: string) => string | undefined;
  /** Read only for an involving-me check, so other recipients never load resident metadata. */
  readProjection: () => Pick<SessionRowProjection, "readCapabilityEntry"> | undefined;
}): boolean {
  const { intent, snapshot, profileId } = params;
  if (!intent.sessionScoped || params.scope === "all") {
    return true;
  }
  if (!profileId) {
    return false;
  }
  const projection = params.readProjection();
  return intent.sessionKeys.some((sessionKey) => {
    // Read the authorized key's resident entry; a missing entry is involved in nothing.
    const authorized = snapshot.sessions.get(sessionKey)?.target;
    const entry = authorized
      ? projection?.readCapabilityEntry({
          agentId: authorized.agentId,
          storePath: authorized.storePath,
          key: authorized.canonicalKey,
        })?.entry
      : undefined;
    if (!entry) {
      return false;
    }
    const identities = new Map<string, SessionActorProfileIdentity | undefined>();
    for (const id of [
      entry.owner?.actor.id,
      sessionCreatorProfileId(entry.createdActor),
      ...(entry.participants ?? []).flatMap(({ identity }) =>
        identity.type === "profile" ? [identity.id] : [],
      ),
      ...Object.keys(entry.profileInvolvement?.profiles ?? {}),
    ]) {
      const current = id ? params.readProfileId(id) : undefined;
      if (id) {
        identities.set(
          id,
          current ? { kind: "resolved", profileId: current, avatarUrl: "" } : undefined,
        );
      }
    }
    const owner = projectSessionOwner(entry, identities, snapshot.cfg)?.actor;
    const states = projectSessionProfileInvolvements(entry, identities);
    return projectSessionPersonalProfileIds(
      projectSessionRelatedProfileIds(entry, identities, owner, states),
      states,
    ).has(profileId);
  });
}
