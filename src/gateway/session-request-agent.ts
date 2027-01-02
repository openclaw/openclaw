import { ok, type Result } from "@openclaw/normalization-core/result";
import type { ErrorShape } from "../../packages/gateway-protocol/src/index.js";
import {
  AgentSelectionRequiredError,
  listAgentIds,
  resolveConfiguredAgentIdSelector,
  tryResolveDefaultAgentId,
  tryResolveSoleAgentId,
} from "../agents/agent-scope.js";
import { tryResolveLegacyCompatibilityAgentId } from "../config/legacy.default-agent-owner.js";
import { resolveAgentMainSessionKey } from "../config/sessions/main-session.js";
import {
  resolvePersistedSessionStoreOwner,
  resolvePersistedSessionStoreOwnerForKey,
} from "../config/sessions/session-store-owner.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  classifySessionKeyShape,
  normalizeAgentId,
  normalizeAgentIdSelectorStrict,
  normalizeMainKey,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import {
  createAgentDatabaseAdmissionErrorShape,
  prepareAgentDatabaseReadAdmissions,
  readAgentDatabaseAdmissionRefusal,
  readAgentDatabaseReadAdmissionRefusal,
} from "../state/agent-database-admission.js";
import { invalidSessionRequest } from "./session-request-error.js";
import { resolveSessionSubscriptionKeys } from "./session-subscription-keys.js";

type RequestedSessionAgentIdResolution =
  | { ok: true; agentId: string }
  | { ok: false; error: ErrorShape };

type RequestedSessionAgentAdmission =
  | "read"
  | "write"
  | ReturnType<typeof prepareAgentDatabaseReadAdmissions>;

export function resolveChatSendSessionKey(
  cfg: OpenClawConfig,
  sessionKey: string,
  agentId: string,
): string {
  return cfg.session?.scope !== "global" && sessionKey.trim().toLowerCase() === "global"
    ? resolveAgentMainSessionKey({ cfg, agentId })
    : sessionKey;
}

function admitRequestedAgent(
  agentId: string,
  admission: RequestedSessionAgentAdmission,
): RequestedSessionAgentIdResolution {
  const refusal =
    typeof admission === "function"
      ? admission(agentId)
      : admission === "read"
        ? readAgentDatabaseReadAdmissionRefusal(agentId)
        : readAgentDatabaseAdmissionRefusal(agentId);
  return refusal
    ? {
        ok: false,
        error: createAgentDatabaseAdmissionErrorShape(refusal),
      }
    : { ok: true, agentId };
}

export type SessionEventAgentScope = readonly [
  eventAgentId: string | undefined,
  routingAgentId: string | undefined,
  compatibilityOwnerAgentId: string | undefined,
];

export function resolveSessionEventAgentScope(
  cfg: OpenClawConfig,
  key: string,
  explicitAgentId?: string,
  publishQualifiedAgent = false,
): SessionEventAgentScope | null {
  const parsed = parseAgentSessionKey(key.trim());
  const keyAgentId = parsed?.agentId ? normalizeAgentId(parsed.agentId) : undefined;
  const explicit =
    explicitAgentId === undefined ? null : normalizeAgentIdSelectorStrict(explicitAgentId);
  if (explicit !== null && !explicit.ok) {
    return null;
  }
  if (explicit?.value && keyAgentId && explicit.value !== keyAgentId) {
    return null;
  }
  const persistedOwner = resolvePersistedSessionStoreOwnerForKey(cfg, key);
  const compatibilityOwnerAgentId = keyAgentId
    ? undefined
    : tryResolveSessionCompatibilityOwnerAgentId(cfg, key);
  const eventAgentId =
    explicit?.value ??
    (publishQualifiedAgent && keyAgentId && listAgentIds(cfg).includes(keyAgentId)
      ? keyAgentId
      : undefined);
  const routingAgentId =
    explicit?.value ??
    keyAgentId ??
    compatibilityOwnerAgentId ??
    (persistedOwner.kind === "retired" ? persistedOwner.agentId : undefined);
  return [eventAgentId, routingAgentId, compatibilityOwnerAgentId];
}

export function resolvePrivateSessionEventBroadcastScope(
  key: string | undefined,
  [eventAgentId, routingAgentId, compatibilityOwnerAgentId]: SessionEventAgentScope,
) {
  return key &&
    !parseAgentSessionKey(key) &&
    !eventAgentId &&
    routingAgentId &&
    !compatibilityOwnerAgentId
    ? {
        agentId: routingAgentId,
        sessionKeys: resolveSessionSubscriptionKeys(key, routingAgentId),
      }
    : undefined;
}

export function tryResolveSessionCompatibilityOwnerAgentId(
  cfg: OpenClawConfig,
  key: string | undefined,
): string | undefined {
  const persistedStoreOwner = resolvePersistedSessionStoreOwnerForKey(cfg, key);
  if (persistedStoreOwner.kind === "configured") {
    return persistedStoreOwner.agentId;
  }
  return persistedStoreOwner.kind === "retired"
    ? undefined
    : (tryResolveLegacyCompatibilityAgentId(cfg) ?? tryResolveSoleAgentId(cfg));
}

export function tryResolveRunLookupAgentId(cfg: OpenClawConfig): string | undefined {
  const owner = resolvePersistedSessionStoreOwner(cfg);
  return owner.kind === "configured" ? owner.agentId : tryResolveDefaultAgentId(cfg);
}

export function resolveRequestedSessionAgentInput(
  key: string | undefined,
  explicitAgentId?: string,
): Result<string | undefined, ErrorShape> {
  if (classifySessionKeyShape(key) === "malformed_agent") {
    return invalidSessionRequest(`malformed session key "${key}"`);
  }
  const agent =
    explicitAgentId === undefined ? null : normalizeAgentIdSelectorStrict(explicitAgentId);
  return agent && !agent.ok
    ? invalidSessionRequest(`Unknown agent id "${explicitAgentId}"`)
    : ok(agent?.value);
}

export function resolveRequestedSessionReadAgentSelector(
  cfg: OpenClawConfig,
  explicitAgentId: string | undefined,
): Result<string | undefined, ErrorShape> {
  if (!explicitAgentId?.trim()) {
    return ok(explicitAgentId);
  }
  const resolved = resolveConfiguredAgentIdSelector(cfg, explicitAgentId);
  return resolved === undefined
    ? invalidSessionRequest(`Unknown agent id "${explicitAgentId}"`)
    : ok(resolved);
}

export function selectRequestedSessionAgentId(
  cfg: OpenClawConfig,
  key: string | undefined,
  explicitAgentId?: string,
): RequestedSessionAgentIdResolution {
  const input = resolveRequestedSessionAgentInput(key, explicitAgentId);
  if (!input.ok) {
    return input;
  }
  const parsed = parseAgentSessionKey(key?.trim());
  const configuredAgentIds = listAgentIds(cfg);
  const normalizedRequestedAgentId = input.value;
  if (normalizedRequestedAgentId && !configuredAgentIds.includes(normalizedRequestedAgentId)) {
    return invalidSessionRequest(`Unknown agent id "${explicitAgentId}"`);
  }
  let ownerKey = key;
  if (parsed?.agentId) {
    const keyAgentId = normalizeAgentId(parsed.agentId);
    const keyIsGlobalMainAlias =
      cfg.session?.scope === "global" &&
      (parsed.rest === "main" || parsed.rest === normalizeMainKey(cfg.session?.mainKey));
    if (keyIsGlobalMainAlias && !configuredAgentIds.includes(keyAgentId)) {
      return invalidSessionRequest(`Unknown agent id "${parsed.agentId}"`);
    }
    if (normalizedRequestedAgentId && keyAgentId !== normalizedRequestedAgentId) {
      return invalidSessionRequest(
        `agent "${explicitAgentId}" does not match session key agent "${keyAgentId}"`,
      );
    }
    if (!keyIsGlobalMainAlias || !normalizedRequestedAgentId) {
      return { ok: true, agentId: keyAgentId };
    }
    ownerKey = "global";
  }

  const persistedStoreOwner = resolvePersistedSessionStoreOwnerForKey(cfg, ownerKey);
  if (persistedStoreOwner.kind === "retired") {
    return invalidSessionRequest(
      `session key belongs to retired agent "${persistedStoreOwner.agentId}"`,
    );
  }
  if (normalizedRequestedAgentId) {
    if (
      persistedStoreOwner.kind === "configured" &&
      persistedStoreOwner.agentId !== normalizedRequestedAgentId
    ) {
      return invalidSessionRequest(
        `agent "${explicitAgentId}" does not match session key agent "${persistedStoreOwner.agentId}"`,
      );
    }
    return { ok: true, agentId: normalizedRequestedAgentId };
  }
  const inferredAgentId = tryResolveSessionCompatibilityOwnerAgentId(cfg, key);
  if (inferredAgentId) {
    return { ok: true, agentId: inferredAgentId };
  }
  const selectionError = new AgentSelectionRequiredError(configuredAgentIds, {
    surface: `session key "${key}"`,
    hint: "Pass agentId or use an agent-prefixed session key.",
  });
  return invalidSessionRequest(selectionError.message);
}

export function resolveRequestedSessionAgentId(
  cfg: OpenClawConfig,
  key: string | undefined,
  explicitAgentId?: string,
  admission: RequestedSessionAgentAdmission = "write",
): RequestedSessionAgentIdResolution {
  const selected = selectRequestedSessionAgentId(cfg, key, explicitAgentId);
  return selected.ok ? admitRequestedAgent(selected.agentId, admission) : selected;
}

export function resolveSessionCreateAgentId(
  cfg: OpenClawConfig,
  input: { key?: string; agentId?: string; parentSessionKey?: string },
): RequestedSessionAgentIdResolution {
  const parentAgentId =
    cfg.agents?.ownership === "explicit" && input.key === undefined && input.agentId === undefined
      ? parseAgentSessionKey(input.parentSessionKey?.trim())?.agentId
      : undefined;
  const agentId = input.agentId ?? parseAgentSessionKey(input.key)?.agentId ?? parentAgentId;
  return resolveRequestedSessionAgentId(
    cfg,
    input.key ?? (agentId === undefined ? "main" : undefined),
    agentId,
  );
}
