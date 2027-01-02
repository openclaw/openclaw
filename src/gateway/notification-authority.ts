import { buildControlUiSessionPath } from "@openclaw/session-url-contract";
import type { NotificationSessionScope } from "../../packages/gateway-protocol/src/schema/push.js";
import { resolveAgentIdentity } from "../agents/identity.js";
import { sessionCreatorProfileId } from "../config/sessions/session-entry-provenance.js";
import type { InternalSessionEntry as SessionEntry } from "../config/sessions/types.js";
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
  type SessionFactsRead,
} from "./session-sharing-preparation.js";
import { prepareProjectedSessionSharing } from "./session-sharing-read.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";

export type NotificationAuthoritySnapshot = {
  cfg: OpenClawConfig;
  sessions: Map<string, PreparedSessionMutationFacts>;
};

export type NotificationSessionFacts = {
  read: (cfg: OpenClawConfig) => Map<string, PreparedSessionMutationFacts>;
  publication: (prepare?: () => Promise<void>) => (() => Promise<void>) | undefined;
};

export async function withNotificationSessionFacts<T>(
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

export function isNotificationSessionInScope(params: {
  intent: NotificationIntent;
  snapshot: NotificationAuthoritySnapshot;
  profileId: string | null;
  scope: NotificationSessionScope;
  readProfileId: (id: string) => string | undefined;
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
    return isProfileInvolvedInSession(entry, snapshot.cfg, profileId, params.readProfileId);
  });
}

export function isSameNotificationSession(
  cfg: OpenClawConfig,
  audience: { sessionKey: string; agentId?: string },
  changed: { sessionKey: string; agentId?: string },
): boolean {
  try {
    const left = resolveSessionStoreIdentity({ cfg, ...audience });
    const right = resolveSessionStoreIdentity({ cfg, ...changed });
    return left.agentId === right.agentId && left.canonicalKey === right.canonicalKey;
  } catch {
    return true;
  }
}

export function isProfileInvolvedInSession(
  entry: SessionEntry,
  cfg: OpenClawConfig,
  profileId: string,
  readProfileId: (id: string) => string | undefined,
): boolean {
  const identities = new Map<string, SessionActorProfileIdentity | undefined>();
  for (const id of [
    entry.owner?.actor.id,
    sessionCreatorProfileId(entry.createdActor),
    ...(entry.participants ?? []).flatMap(({ identity }) =>
      identity.type === "profile" ? [identity.id] : [],
    ),
    ...Object.keys(entry.profileInvolvement?.profiles ?? {}),
  ]) {
    const current = id ? readProfileId(id) : undefined;
    if (id) {
      identities.set(
        id,
        current ? { kind: "resolved", profileId: current, avatarUrl: "" } : undefined,
      );
    }
  }
  const owner = projectSessionOwner(entry, identities, cfg)?.actor;
  const states = projectSessionProfileInvolvements(entry, identities);
  return projectSessionPersonalProfileIds(
    projectSessionRelatedProfileIds(entry, identities, owner, states),
    states,
  ).has(profileId);
}
