import { isDeepStrictEqual } from "node:util";
import {
  normalizeSessionColorValue,
  type SessionCatalogHost,
  type SessionCatalogSession,
} from "../../../packages/gateway-protocol/src/index.js";
import { listAgentIds } from "../../agents/agent-scope.js";
import type { SessionEntry } from "../../config/sessions.js";
import { canReadSessionAccess } from "../../config/sessions/session-access.js";
import type { SessionEntrySummary } from "../../config/sessions/session-accessor.js";
import {
  resolveSessionCreatorActor,
  sessionCreatorProfileId,
} from "../../config/sessions/session-entry-provenance.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { noteSessionCatalogEntryRead } from "../../plugins/session-catalog-source-scope.js";
import type {
  SessionCatalogEntrySnapshot,
  SessionCatalogProvider,
} from "../../plugins/session-catalog.js";
import {
  normalizeAgentId,
  parseAgentSessionKey,
  resolveAgentIdFromSessionKey,
} from "../../routing/session-key.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { getPreparedAgentDeletionDiscovery } from "../../state/agent-deletion-journal-status.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { projectSessionActor } from "../session-identity-projection.js";
import type { SessionEntryPair } from "../session-list-order.js";
import { tryResolveSessionCompatibilityOwnerAgentId } from "../session-request-agent.js";
import type { SessionRowProjection } from "../session-row-projection.js";
import { resolveStoredSessionKeyForAgentStore } from "../session-store-key.js";
import type { SessionActorProfileIdentity } from "../session-utils-contracts.js";
import { prepareSessionRowSelection } from "../session-utils-list.js";

export type SessionCatalogInstances = Map<
  string,
  Pick<SessionEntry, "sessionId" | "pluginOwnerId" | "createdActor">
>;

type SessionCatalogRequestEntrySnapshot = {
  sessionEntries: SessionCatalogEntrySnapshot;
  freeze: () => void;
  captureHostInstances: (host: SessionCatalogHost, instances: SessionCatalogInstances) => void;
  entryForSession: (sessionKey: string) => SessionEntry | undefined;
  sourceKeyForSession: (session: SessionCatalogSession) => string | undefined;
  isMember: (sessionKey: string, profileId: string) => boolean;
  canReadAccess: (
    sessionKey: string,
    profileMatches: Parameters<typeof canReadSessionAccess>[3],
  ) => boolean;
  projectHostSessions: (
    host: SessionCatalogHost,
    instances: SessionCatalogInstances,
    audience?: SessionCatalogProvider["audience"],
  ) => SessionCatalogHost;
};

type CapturedAgentEntries = {
  pairs: readonly SessionEntryPair[];
  summaries?: readonly SessionEntrySummary[];
  catalog?: CatalogEntries;
  index?: ReadonlyMap<string, SessionEntry>;
};

type CatalogEntries = ReturnType<NonNullable<SessionCatalogEntrySnapshot["entriesForCatalog"]>>;

type PlanningEntries = {
  revision: object;
  entriesByAgentId: Map<string, CapturedAgentEntries>;
  catalogEntries: CatalogEntries;
};

// Retire on accepted entry/roster changes, not unrelated runtime invalidations.
const planningEntriesByProjection = new WeakMap<
  SessionRowProjection,
  {
    configs: WeakMap<OpenClawConfig, Map<string, PlanningEntries>>;
    agents: Map<string, CapturedAgentEntries>;
  }
>();

// Keep the projection-lifetime listener outside the request's snapshot closure.
function planningEntriesOwner(projection: SessionRowProjection) {
  let owner = planningEntriesByProjection.get(projection);
  if (!owner) {
    owner = { configs: new WeakMap(), agents: new Map() };
    planningEntriesByProjection.set(projection, owner);
    const captured = owner;
    projection.onSelectionChange((change) => {
      captured.configs = new WeakMap();
      // Per-agent selection uses the logical owner. Topology resets retire every capture.
      if (change.kind === "row") {
        captured.agents.delete(change.agentId);
      } else {
        captured.agents.clear();
      }
    });
  }
  return owner;
}

// Retain neutral displays within the row owner's lifetime; visibility is applied afterward.
const projectedHosts = new WeakMap<
  SessionRowProjection,
  Map<
    string,
    {
      revision: object | undefined;
      identityRevision: object | undefined;
      cfg: OpenClawConfig;
      fallbackAgentId: string;
      adoptionRevision: object | undefined;
      audience: SessionCatalogProvider["audience"];
      source: string;
      host: SessionCatalogHost;
    }
  >
>();
const adoptionRevisions = new WeakMap<SessionCatalogInstances, object>();
// Neutral source facts survive redacted presentation; this cache never stores a caller grant.
const catalogSourceKeys = new WeakMap<SessionCatalogSession, string>();

function resolveCatalogEntryAgent(
  cfg: OpenClawConfig,
  fallbackAgentId: string,
  sessionKey: string,
) {
  const parsed = parseAgentSessionKey(sessionKey);
  return parsed?.agentId
    ? normalizeAgentId(parsed.agentId)
    : resolveAgentIdFromSessionKey(
        sessionKey,
        tryResolveSessionCompatibilityOwnerAgentId(cfg, sessionKey) ?? fallbackAgentId,
      );
}

export function selectSessionCatalogEntryKeys(
  cfg: OpenClawConfig,
  fallbackAgentId: string,
  sessionKeys: readonly string[],
) {
  const byAgent = new Map<string, Set<string>>();
  for (const key of sessionKeys) {
    const agentId = resolveCatalogEntryAgent(cfg, fallbackAgentId, key);
    let candidates = byAgent.get(agentId);
    if (!candidates) {
      byAgent.set(agentId, (candidates = new Set()));
    }
    candidates.add(key);
    const canonical = resolveStoredSessionKeyForAgentStore({ cfg, agentId, sessionKey: key });
    if (canonical) {
      candidates.add(canonical);
    }
  }
  return byAgent;
}

export function createSessionCatalogRequestEntrySnapshot(params: {
  cfg: OpenClawConfig;
  fallbackAgentId: string;
  projection: SessionRowProjection;
  selection?: ReturnType<typeof selectSessionCatalogEntryKeys>;
}): SessionCatalogRequestEntrySnapshot {
  const { selection } = params;
  if (params.projection.needsSelectionPreparation({ metadataOnly: true, keys: selection })) {
    throw new Error("Prepare current session metadata before capturing catalog entries");
  }
  const planningOwner =
    selection === undefined ? planningEntriesOwner(params.projection) : undefined;
  const cachedPlanning = planningOwner?.configs.get(params.cfg)?.get(params.fallbackAgentId);
  const deletions = cachedPlanning
    ? undefined
    : getPreparedAgentDeletionDiscovery(resolveOpenClawStateSqlitePath());
  // Retained provider pages must not keep the weak key for the full planning roster alive.
  const planningRevision = cachedPlanning?.revision ?? {};
  const entriesByAgentId =
    cachedPlanning?.entriesByAgentId ?? new Map<string, CapturedAgentEntries>();
  const actorBySessionKey = new Map<string, SessionCatalogSession["createdActor"]>();
  let frozen = false;
  // Hosts share human identities within this request; a new snapshot must see profile edits.
  const userProfileIdentityById = new Map<string, SessionActorProfileIdentity | undefined>();
  let catalogEntries = cachedPlanning?.catalogEntries;
  const entryAgentId = (sessionKey: string) =>
    resolveCatalogEntryAgent(params.cfg, params.fallbackAgentId, sessionKey);

  const captureAgentEntries = (rawAgentId: string): CapturedAgentEntries | undefined => {
    const agentId = normalizeAgentId(rawAgentId);
    const previous = entriesByAgentId.get(agentId);
    // Catalog discovery omits deleted stores; targeted session reads retain their refusal.
    if (
      previous ||
      frozen ||
      (deletions?.status === "present" &&
        deletions.entries.some((entry) => entry.agentId === agentId))
    ) {
      return previous;
    }
    let captured = planningOwner?.agents.get(agentId);
    if (!captured) {
      const entries = prepareSessionRowSelection(
        params.projection,
        { agentId },
        {
          metadataPrepared: true,
          candidateKeys: selection ? (selection.get(agentId) ?? new Set()) : undefined,
        },
      ).entries("all");
      captured = { pairs: entries };
      planningOwner?.agents.set(agentId, captured);
    }
    entriesByAgentId.set(agentId, captured);
    return captured;
  };

  const entriesForAgent = (agentId: string): readonly SessionEntrySummary[] => {
    const captured = captureAgentEntries(agentId);
    if (!captured) {
      return [];
    }
    return (captured.summaries ??= Object.freeze(
      captured.pairs.map(([sessionKey, entry]) => Object.freeze({ sessionKey, entry })),
    ));
  };

  const entriesForCatalog: NonNullable<SessionCatalogEntrySnapshot["entriesForCatalog"]> = () => {
    if (catalogEntries) {
      return catalogEntries;
    }
    const flattened: CatalogEntries = [];
    const append = (agentId: string) => {
      const captured = captureAgentEntries(agentId);
      if (captured) {
        captured.catalog ??= captured.pairs.map(([sessionKey, entry]) =>
          Object.freeze({ sessionKey, entry, agentId }),
        );
        for (const entry of captured.catalog) {
          flattened.push(entry);
        }
      }
    };
    append(params.fallbackAgentId);
    for (const agentId of listAgentIds(params.cfg)) {
      if (agentId !== params.fallbackAgentId) {
        append(agentId);
      }
    }
    Object.freeze(flattened);
    return (catalogEntries = flattened);
  };

  const canonicalKeyForSession = (sessionKey: string) =>
    resolveStoredSessionKeyForAgentStore({
      cfg: params.cfg,
      agentId: entryAgentId(sessionKey),
      sessionKey,
    });

  const entryForSession = (sessionKey: string): SessionEntry | undefined => {
    const agentId = entryAgentId(sessionKey);
    const captured = captureAgentEntries(agentId);
    if (!captured) {
      return undefined;
    }
    const index = (captured.index ??= new Map(captured.pairs));
    const canonicalKey = resolveStoredSessionKeyForAgentStore({
      cfg: params.cfg,
      agentId,
      sessionKey,
    });
    const requested = index.get(sessionKey);
    const canonical = index.get(canonicalKey);
    return canonical && (!requested || (canonical.updatedAt ?? 0) > (requested.updatedAt ?? 0))
      ? canonical
      : requested;
  };

  const createdActorForSession = (sessionKey: string): SessionCatalogSession["createdActor"] => {
    if (actorBySessionKey.has(sessionKey)) {
      return actorBySessionKey.get(sessionKey);
    }
    const entry = entryForSession(sessionKey);
    const actor = projectSessionActor(
      resolveSessionCreatorActor(entry?.createdActor),
      userProfileIdentityById,
      params.cfg,
      Boolean(sessionCreatorProfileId(entry?.createdActor)),
    );
    actorBySessionKey.set(sessionKey, actor);
    return actor;
  };

  const sessionEntries: SessionCatalogEntrySnapshot = {
    entriesForAgent: (agentId) => {
      noteSessionCatalogEntryRead(sessionEntries);
      return entriesForAgent(agentId);
    },
    entriesForCatalog: () => {
      noteSessionCatalogEntryRead(sessionEntries);
      return entriesForCatalog();
    },
  };
  return {
    sessionEntries,
    freeze: () => {
      // Capture before provider admission/IO, even when a provider first reads after awaiting.
      // A key first resolved after deletion/recreation cannot prove the original adoption.
      const entries = entriesForCatalog();
      if (planningOwner && !cachedPlanning) {
        const configs = planningOwner.configs;
        let agents = configs.get(params.cfg);
        if (!agents) {
          agents = new Map();
          configs.set(params.cfg, agents);
        }
        agents.set(params.fallbackAgentId, {
          revision: planningRevision,
          entriesByAgentId,
          catalogEntries: entries,
        });
      }
      sessionEntries.revision = planningOwner ? planningRevision : undefined;
      frozen = true;
    },
    captureHostInstances: (host, instances) => {
      adoptionRevisions.set(instances, planningRevision);
      for (const session of host.sessions) {
        if (!session.sessionKey) {
          continue;
        }
        const entry = entryForSession(session.sessionKey);
        if (entry) {
          const { sessionId, pluginOwnerId, createdActor } = entry;
          instances.set(session.sessionKey, { sessionId, pluginOwnerId, createdActor });
        }
      }
    },
    entryForSession,
    sourceKeyForSession: (session) => catalogSourceKeys.get(session) ?? session.sessionKey,
    canReadAccess: (sessionKey, profileMatches) => {
      const entry = entryForSession(sessionKey);
      return Boolean(
        entry &&
        canReadSessionAccess(params.cfg, canonicalKeyForSession(sessionKey), entry, profileMatches),
      );
    },
    isMember: (sessionKey, profileId) => {
      const target = params.projection.sharingTarget({
        key: sessionKey,
        agentId: entryAgentId(sessionKey),
      });
      return Boolean(
        target && params.projection.hasMembership(target.storePath, target.storeKey, profileId),
      );
    },
    projectHostSessions: (host, instances, audience) => {
      const source = JSON.stringify(host);
      const revision = params.projection.sharingRevision;
      const identityRevision = params.projection.state.rowContext.identityProjection?.revision;
      const adoptionRevision = adoptionRevisions.get(instances);
      let hosts = projectedHosts.get(params.projection);
      const cached = hosts?.get(host.hostId);
      if (
        revision &&
        adoptionRevision &&
        cached?.revision === revision &&
        cached.identityRevision === identityRevision &&
        cached.cfg === params.cfg &&
        cached.fallbackAgentId === params.fallbackAgentId &&
        cached.adoptionRevision === adoptionRevision &&
        cached.audience === audience &&
        cached.source === source
      ) {
        return cached.host;
      }
      // Providers can update returned objects in place; detach only changed publications.
      const snapshot: SessionCatalogHost = JSON.parse(source);
      for (const session of snapshot.sessions) {
        const { sessionKey, color: rawColor } = session;
        delete session.sessionKey;
        delete session.color;
        const color = typeof rawColor === "string" ? normalizeSessionColorValue(rawColor) : null;
        if (color) {
          session.color = color;
        }
        if (audience === "session-viewers") {
          // Publication attribution belongs to the provider, not a local adoption claim.
          continue;
        }
        delete session.createdActor;
        const original = sessionKey ? instances.get(sessionKey) : undefined;
        const current = sessionKey ? entryForSession(sessionKey) : undefined;
        // Never attach a reusable key's new creator to the previous provider instance.
        if (
          !original ||
          !current ||
          original.sessionId !== current.sessionId ||
          original.pluginOwnerId !== current.pluginOwnerId ||
          current.initializationPending === true ||
          !isDeepStrictEqual(original.createdActor, current.createdActor)
        ) {
          continue;
        }
        session.sessionKey = sessionKey;
        const createdActor = sessionKey ? createdActorForSession(sessionKey) : undefined;
        if (createdActor) {
          session.createdActor = createdActor;
        }
      }
      const projected = freezeJsonSnapshot(snapshot);
      for (let index = 0; index < projected.sessions.length; index++) {
        const sourceKey = host.sessions[index]?.sessionKey;
        if (sourceKey) {
          catalogSourceKeys.set(projected.sessions[index]!, sourceKey);
        }
      }
      if (!hosts) {
        hosts = new Map();
        projectedHosts.set(params.projection, hosts);
      }
      hosts.delete(host.hostId);
      hosts.set(host.hostId, {
        revision,
        identityRevision,
        cfg: params.cfg,
        fallbackAgentId: params.fallbackAgentId,
        adoptionRevision,
        audience,
        source,
        host: projected,
      });
      if (hosts.size > 128) {
        hosts.delete(hosts.keys().next().value!);
      }
      return projected;
    },
  };
}
