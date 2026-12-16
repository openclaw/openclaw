import {
  resolveIntegerOption,
  resolveNonNegativeIntegerOption,
} from "@openclaw/normalization-core/number-coercion";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH,
  isSubagentSpawnDepthAllowed,
} from "../../../config/agent-limits.js";
import { resolveSessionStorePathCore } from "../../../config/sessions/paths.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import {
  isAcpSessionKey,
  isSubagentSessionKey,
  parseAgentSessionKey,
} from "../../../routing/session-key.js";
import type { InputProvenance } from "../../../sessions/input-provenance.js";
import { readDelegatedToolPolicy, type DelegatedToolPolicy } from "../../delegated-tool-policy.js";
import {
  normalizeInheritedToolAllowlist,
  normalizeInheritedToolDenylist,
} from "../../inherited-tool-deny.js";
import { matchesSubagentChildSessionIdentity } from "../registry/subagent-child-owner-match.js";
import { getSubagentDepthFromSessionStore } from "./subagent-depth.js";
import {
  asSessionCapabilityLookup,
  createSubagentSessionStore,
  isSessionCapabilityLookup,
  type PreparedSessionCapabilityEntry,
  type SessionCapabilityEntry,
  type SessionCapabilityStore,
} from "./subagent-session-store.js";

export type {
  PreparedSessionCapabilityEntry,
  SessionCapabilityStore,
} from "./subagent-session-store.js";

type SubagentSessionRole = "main" | "orchestrator" | "leaf";
type SubagentControlScope = "children" | "none";

type PersistedSubagentToolPolicyEnvelope = {
  sessionKey: string;
  spawnedBy: string;
  completionOwnerSessionKey?: string;
  inheritedToolAllow: string[];
  inheritedToolDeny: string[];
  inheritedToolPolicySource?: "sender";
  delegatedToolPolicy?: DelegatedToolPolicy;
};

function normalizeSubagentRole(value: unknown): SubagentSessionRole | undefined {
  const trimmed = normalizeOptionalLowercaseString(value);
  return trimmed === "main" || trimmed === "orchestrator" || trimmed === "leaf"
    ? trimmed
    : undefined;
}

function normalizeSubagentControlScope(value: unknown): SubagentControlScope | undefined {
  const trimmed = normalizeOptionalLowercaseString(value);
  return trimmed === "children" || trimmed === "none" ? trimmed : undefined;
}

function shouldInspectStoredSubagentEnvelope(sessionKey: string): boolean {
  // ACP session keys can represent resumed subagents only when their persisted
  // envelope carries subagent metadata or points back to a subagent parent.
  return isSubagentSessionKey(sessionKey) || isAcpSessionKey(sessionKey);
}

function isDashboardSessionKey(sessionKey: string): boolean {
  return parseAgentSessionKey(sessionKey)?.rest.startsWith("dashboard:") === true;
}

function isSameAgentSessionStore(leftSessionKey: string, rightSessionKey: string): boolean {
  const leftAgentId = parseAgentSessionKey(leftSessionKey)?.agentId;
  const rightAgentId = parseAgentSessionKey(rightSessionKey)?.agentId;
  return Boolean(leftAgentId) && leftAgentId === rightAgentId;
}

export function resolveSessionCapabilityEntry(params: {
  sessionKey: string;
  cfg?: OpenClawConfig;
  store?: SessionCapabilityStore;
}): SessionCapabilityEntry | undefined {
  if (params.store) {
    const store = asSessionCapabilityLookup(params.store);
    return store.get(params.sessionKey) ?? store.getById(params.sessionKey);
  }
  if (!params.cfg) {
    return undefined;
  }
  const parsed = parseAgentSessionKey(params.sessionKey);
  if (!parsed?.agentId) {
    return undefined;
  }
  const storePath = resolveSessionStorePathCore(params.cfg.session?.store, {
    agentId: parsed.agentId,
  });
  const store = createSubagentSessionStore(storePath, parsed.agentId);
  return store.get(params.sessionKey) ?? store.getById(params.sessionKey);
}

export function resolveSubagentCapabilityStore(
  sessionKey: string | undefined | null,
  opts?: {
    cfg?: OpenClawConfig;
    store?: SessionCapabilityStore;
    agentId?: string;
    preparedSessionEntry?: PreparedSessionCapabilityEntry;
  },
): SessionCapabilityStore | undefined {
  const normalizedSessionKey = normalizeOptionalString(sessionKey);
  if (!normalizedSessionKey || opts?.store) {
    return opts?.store;
  }
  // Dashboard key shape permits only a store lookup. Callers still require a
  // persisted spawn envelope before granting subagent authority.
  if (
    !opts?.cfg ||
    (!shouldInspectStoredSubagentEnvelope(normalizedSessionKey) &&
      !isDashboardSessionKey(normalizedSessionKey))
  ) {
    return undefined;
  }
  const parsed = parseAgentSessionKey(normalizedSessionKey);
  if (!parsed?.agentId) {
    return undefined;
  }
  const storePath = resolveSessionStorePathCore(opts.cfg.session?.store, {
    agentId: parsed.agentId,
  });
  return createSubagentSessionStore(
    storePath,
    parsed.agentId,
    opts.preparedSessionEntry?.sessionKey === normalizedSessionKey
      ? opts.preparedSessionEntry
      : undefined,
  );
}

export function resolveSubagentCapabilities(params: { depth: number; maxSpawnDepth?: number }) {
  const depth = resolveNonNegativeIntegerOption(params.depth, 0);
  const maxSpawnDepth = resolveIntegerOption(
    params.maxSpawnDepth,
    DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH,
    { min: 1 },
  );
  const role: SubagentSessionRole =
    depth <= 0
      ? "main"
      : isSubagentSpawnDepthAllowed(depth, maxSpawnDepth)
        ? "orchestrator"
        : "leaf";
  const controlScope: SubagentControlScope = role === "leaf" ? "none" : "children";
  return {
    depth,
    role,
    controlScope,
  };
}

function isStoredSubagentEnvelopeSession(
  params: {
    sessionKey: string;
    cfg?: OpenClawConfig;
    store?: SessionCapabilityStore;
    entry?: SessionCapabilityEntry;
  },
  visited = new Set<string>(),
): boolean {
  const normalizedSessionKey = normalizeOptionalString(params.sessionKey);
  if (!normalizedSessionKey || visited.has(normalizedSessionKey)) {
    return false;
  }
  visited.add(normalizedSessionKey);

  if (isSubagentSessionKey(normalizedSessionKey)) {
    return true;
  }
  const dashboardSession = isDashboardSessionKey(normalizedSessionKey);
  if (!isAcpSessionKey(normalizedSessionKey) && !dashboardSession) {
    return false;
  }

  const entry =
    params.entry ??
    resolveSessionCapabilityEntry({
      sessionKey: normalizedSessionKey,
      cfg: params.cfg,
      store: params.store,
    });
  if (dashboardSession) {
    return (
      typeof entry?.spawnDepth === "number" &&
      Number.isInteger(entry.spawnDepth) &&
      entry.spawnDepth >= 1 &&
      Boolean(normalizeOptionalString(entry.spawnedBy))
    );
  }
  if (
    normalizeSubagentRole(entry?.subagentRole) ||
    normalizeSubagentControlScope(entry?.subagentControlScope)
  ) {
    return true;
  }

  const spawnedBy = normalizeOptionalString(entry?.spawnedBy);
  if (!spawnedBy) {
    return false;
  }
  const parentStore =
    isSameAgentSessionStore(normalizedSessionKey, spawnedBy) ||
    (isSessionCapabilityLookup(params.store) && params.store.authoritative)
      ? params.store
      : undefined;
  // Follow parent links across stored ACP envelopes to recover subagent identity
  // for resumed sessions, while `visited` prevents malformed cycles.
  return isStoredSubagentEnvelopeSession(
    {
      sessionKey: spawnedBy,
      cfg: params.cfg,
      store: parentStore,
    },
    visited,
  );
}

export function isSubagentEnvelopeSession(
  sessionKey: string | undefined | null,
  opts?: {
    cfg?: OpenClawConfig;
    store?: SessionCapabilityStore;
    entry?: SessionCapabilityEntry;
  },
): boolean {
  const normalizedSessionKey = normalizeOptionalString(sessionKey);
  if (!normalizedSessionKey) {
    return false;
  }
  if (isSubagentSessionKey(normalizedSessionKey)) {
    return true;
  }
  if (!isAcpSessionKey(normalizedSessionKey) && !isDashboardSessionKey(normalizedSessionKey)) {
    return false;
  }
  if (isDashboardSessionKey(normalizedSessionKey) && !opts?.entry && !opts?.store) {
    return false;
  }
  const store = resolveSubagentCapabilityStore(normalizedSessionKey, opts);
  return isStoredSubagentEnvelopeSession({
    sessionKey: normalizedSessionKey,
    cfg: opts?.cfg,
    store,
    entry: opts?.entry,
  });
}

/** Visible spawns are interactive sessions; a dashboard key alone grants nothing. */
export function isVisibleSpawnedSession(
  sessionKey: string,
  opts?: {
    cfg?: OpenClawConfig;
    store?: SessionCapabilityStore;
    entry?: SessionCapabilityEntry;
  },
): boolean {
  if (!isDashboardSessionKey(sessionKey)) {
    return false;
  }
  const entry =
    opts?.entry ??
    resolveSessionCapabilityEntry({ sessionKey, cfg: opts?.cfg, store: opts?.store });
  return (
    entry?.createdVia === "spawn" &&
    isStoredSubagentEnvelopeSession({ sessionKey, cfg: opts?.cfg, store: opts?.store, entry })
  );
}

export function visibleParentInputProvenance(
  sourceSessionKey: string | undefined,
  targetSessionKey: string,
  entry: SessionCapabilityEntry | undefined,
): Pick<InputProvenance, "sourceRelation"> {
  return sourceSessionKey &&
    entry?.spawnedBy === sourceSessionKey &&
    isVisibleSpawnedSession(targetSessionKey, { entry })
    ? { sourceRelation: "parent" }
    : {};
}

/**
 * Resolve a persisted child envelope that is strong enough to carry authority.
 * Session-key shape alone is useful for fail-closed subagent restrictions, but
 * never sufficient to bypass requester-scoped policy re-resolution.
 */
export function resolvePersistedSubagentToolPolicyEnvelope(
  sessionKey: string | undefined | null,
  opts?: {
    cfg?: OpenClawConfig;
    store?: SessionCapabilityStore;
    agentId?: string;
    directCompletion?: {
      sourceSessionKey: string;
      sourceSessionId?: string;
      oneShotSourceRevision?: string;
      targetSessionKey: string;
    };
  },
  visited = new Set<string>(),
): PersistedSubagentToolPolicyEnvelope | undefined {
  const stored = resolveStoredSubagentToolPolicy(sessionKey, opts);
  if (!stored) {
    return undefined;
  }
  const { sessionKey: normalizedSessionKey, store, entry } = stored;
  if (visited.has(normalizedSessionKey) || visited.size >= 32) {
    return undefined;
  }
  visited.add(normalizedSessionKey);
  const spawnedBy = normalizeOptionalString(entry?.spawnedBy);
  const hasSpawnDepth =
    typeof entry?.spawnDepth === "number" &&
    Number.isInteger(entry.spawnDepth) &&
    entry.spawnDepth >= 1;
  const role = normalizeSubagentRole(entry?.subagentRole);
  const controlScope = normalizeSubagentControlScope(entry?.subagentControlScope);
  if (!entry || !spawnedBy || entry.inheritedToolPolicyVersion !== 1) {
    return undefined;
  }
  const completionOwnerSessionKey = normalizeOptionalString(entry.completionOwnerSessionKey);
  const classified = isSubagentEnvelopeSession(normalizedSessionKey, { ...opts, store, entry });
  if (!(classified && (hasSpawnDepth || role !== undefined || controlScope !== undefined))) {
    // An unrestricted one-shot ACP child records a direct parent, not a subagent role.
    // Only the exact consumed completion receipt can use that edge to replay the parent's cap.
    const receipt = opts?.directCompletion;
    if (
      classified ||
      entry.spawnDepth !== undefined ||
      entry.subagentRole !== undefined ||
      entry.subagentControlScope !== undefined ||
      !isAcpSessionKey(normalizedSessionKey) ||
      entry.createdVia !== "spawn" ||
      entry.inheritedToolPolicySource !== undefined ||
      entry.delegatedToolPolicy !== undefined ||
      ![entry.inheritedToolAllow, entry.inheritedToolDeny].every(
        (list) =>
          list === undefined ||
          (Array.isArray(list) &&
            list.length > 0 &&
            list.every((name) => typeof name === "string" && name.trim())),
      ) ||
      receipt?.sourceSessionKey !== normalizedSessionKey ||
      !receipt.sourceSessionId ||
      !receipt.oneShotSourceRevision ||
      typeof entry.sessionId !== "string" ||
      typeof entry.lifecycleRevision !== "string" ||
      !matchesSubagentChildSessionIdentity(
        {
          childSessionIdentity: {
            sessionId: receipt.sourceSessionId,
            lifecycleRevision: receipt.oneShotSourceRevision,
          },
        },
        { sessionId: entry.sessionId, lifecycleRevision: entry.lifecycleRevision },
      ) ||
      receipt.targetSessionKey !== spawnedBy ||
      completionOwnerSessionKey !== spawnedBy
    ) {
      return undefined;
    }
  }
  let delegatedToolPolicy = readDelegatedToolPolicy(entry.delegatedToolPolicy);
  if (delegatedToolPolicy) {
    const targetAgentId = delegatedToolPolicy.targetAgentId;
    const direct = spawnedBy === delegatedToolPolicy.requesterSessionKey;
    const parent =
      !direct && isSameAgentSessionStore(normalizedSessionKey, spawnedBy)
        ? resolvePersistedSubagentToolPolicyEnvelope(spawnedBy, { ...opts, store }, visited)
        : undefined;
    if (
      parseAgentSessionKey(normalizedSessionKey)?.agentId !== targetAgentId ||
      (!direct &&
        (parent?.delegatedToolPolicy?.requesterSessionKey !==
          delegatedToolPolicy.requesterSessionKey ||
          parent.delegatedToolPolicy?.targetAgentId !== targetAgentId))
    ) {
      delegatedToolPolicy = undefined;
    }
  }
  return {
    sessionKey: normalizedSessionKey,
    spawnedBy,
    ...(completionOwnerSessionKey ? { completionOwnerSessionKey } : {}),
    inheritedToolAllow: normalizeInheritedToolAllowlist(entry.inheritedToolAllow),
    inheritedToolDeny: normalizeInheritedToolDenylist(entry.inheritedToolDeny),
    delegatedToolPolicy,
    ...(entry.inheritedToolPolicySource === "sender"
      ? { inheritedToolPolicySource: entry.inheritedToolPolicySource }
      : {}),
  };
}

export function resolveStoredSubagentCapabilities(
  sessionKey: string | undefined | null,
  opts?: {
    cfg?: OpenClawConfig;
    store?: SessionCapabilityStore;
    agentId?: string;
  },
) {
  const normalizedSessionKey = normalizeOptionalString(sessionKey);
  const maxSpawnDepth =
    opts?.cfg?.agents?.defaults?.subagents?.maxSpawnDepth ?? DEFAULT_SUBAGENT_MAX_SPAWN_DEPTH;
  if (!normalizedSessionKey) {
    return resolveSubagentCapabilities({ depth: 0, maxSpawnDepth });
  }
  let depthStore = opts?.store;
  if (shouldInspectStoredSubagentEnvelope(normalizedSessionKey)) {
    depthStore = resolveSubagentCapabilityStore(normalizedSessionKey, opts);
    const entry = resolveSessionCapabilityEntry({
      sessionKey: normalizedSessionKey,
      cfg: opts?.cfg,
      store: depthStore,
    });
    // Explicit records may be partial. Lazy lookups retain their memo while
    // the depth helper follows the parent chain.
    if (
      opts?.cfg &&
      !isSessionCapabilityLookup(depthStore) &&
      typeof entry?.spawnDepth !== "number"
    ) {
      depthStore = undefined;
    }
  }
  const depth = getSubagentDepthFromSessionStore(normalizedSessionKey, {
    cfg: opts?.cfg,
    store: depthStore,
    agentId: opts?.agentId,
  });
  // Current policy is authoritative. Persisted role/scope describe the policy
  // at creation time and must not leave existing sessions permanently stale
  // after an operator changes the depth cap or upgrades to a new default.
  return resolveSubagentCapabilities({ depth, maxSpawnDepth });
}

function resolveStoredSubagentToolPolicy(
  sessionKey: string | undefined | null,
  opts?: { cfg?: OpenClawConfig; store?: SessionCapabilityStore },
) {
  const normalizedSessionKey = normalizeOptionalString(sessionKey);
  if (
    !normalizedSessionKey ||
    (!shouldInspectStoredSubagentEnvelope(normalizedSessionKey) &&
      !(opts?.store && isDashboardSessionKey(normalizedSessionKey)))
  ) {
    return undefined;
  }
  const store = resolveSubagentCapabilityStore(normalizedSessionKey, opts);
  const entry = resolveSessionCapabilityEntry({
    sessionKey: normalizedSessionKey,
    cfg: opts?.cfg,
    store,
  });
  return { sessionKey: normalizedSessionKey, store, entry };
}

export function resolveStoredSubagentInheritedToolDenylist(
  sessionKey: string | undefined | null,
  opts?: { cfg?: OpenClawConfig; store?: SessionCapabilityStore },
): string[] {
  return normalizeInheritedToolDenylist(
    resolveStoredSubagentToolPolicy(sessionKey, opts)?.entry?.inheritedToolDeny,
  );
}

/** Only a stored literal `true` from spawn grants `message`; anything else fails closed. */
export function resolveStoredSubagentMessageToolEnabled(
  sessionKey: string | undefined | null,
  opts?: { cfg?: OpenClawConfig; store?: SessionCapabilityStore },
): boolean {
  return (
    resolveStoredSubagentToolPolicy(sessionKey, opts)?.entry?.subagentMessageToolEnabled === true
  );
}

export function resolveStoredSubagentInheritedToolAllowlist(
  sessionKey: string | undefined | null,
  opts?: { cfg?: OpenClawConfig; store?: SessionCapabilityStore },
): string[] {
  return normalizeInheritedToolAllowlist(
    resolveStoredSubagentToolPolicy(sessionKey, opts)?.entry?.inheritedToolAllow,
  );
}
