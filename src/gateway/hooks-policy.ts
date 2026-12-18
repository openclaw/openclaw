import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { listAgentIds, tryResolveAgentOperationAgentId } from "../agents/agent-scope-config.js";
import {
  type PersistedSessionStoreOwner,
  resolvePersistedSessionStoreOwnerForKey,
} from "../config/sessions/session-store-owner.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeAgentId, normalizeAgentIdStrict } from "../routing/session-key.js";

export function resolveAllowedAgentIds(raw: string[] | undefined): Set<string> | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const allowed = new Set<string>();
  for (const entry of raw) {
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed === "*") {
      return undefined;
    }
    allowed.add(normalizeAgentId(trimmed));
  }
  return allowed;
}

export type HookAgentPolicyResolved = {
  defaultAgentId?: string;
  globalSessionStoreOwner: PersistedSessionStoreOwner;
  knownAgentIds: Set<string>;
  allowedAgentIds?: Set<string>;
};

export function resolveHookAgentPolicy(cfg: OpenClawConfig): HookAgentPolicyResolved {
  const defaultAgentId = tryResolveAgentOperationAgentId(cfg);
  const globalSessionStoreOwner =
    cfg.session?.scope === "global"
      ? resolvePersistedSessionStoreOwnerForKey(cfg, "global")
      : { kind: "none" as const };
  const knownAgentIds = new Set(listAgentIds(cfg));
  if (defaultAgentId) {
    knownAgentIds.add(defaultAgentId);
  }
  const allowedAgentIds = resolveAllowedAgentIds(cfg.hooks?.allowedAgentIds);
  return { defaultAgentId, globalSessionStoreOwner, knownAgentIds, allowedAgentIds };
}

export type HookTargetAgentResolution =
  | { ok: true; selectedAgentId?: string; effectiveAgentId: string }
  | { ok: false; code: "unknown-agent"; agentId: string; error: string }
  | { ok: false; code: "agent-required"; error: string }
  | {
      ok: false;
      code: "owner-conflict";
      agentId: string;
      ownerAgentId: string;
      error: string;
    }
  | { ok: false; code: "owner-retired"; ownerAgentId: string; error: string };

export function resolveEffectiveHookTargetAgentId(
  hooksConfig: { agentPolicy: HookAgentPolicyResolved },
  agentId: string | undefined,
  source: "request" | "mapping",
): HookTargetAgentResolution {
  const raw = normalizeOptionalString(agentId);
  let selectedAgentId: string | undefined;
  if (source === "mapping" && raw) {
    const normalized = normalizeAgentId(raw);
    selectedAgentId = hooksConfig.agentPolicy.knownAgentIds.has(normalized)
      ? normalized
      : hooksConfig.agentPolicy.defaultAgentId;
  } else if (source === "request" && raw) {
    const normalized = normalizeAgentIdStrict(raw);
    const requestedAgentId = normalized.ok ? normalized.value : raw;
    if (!normalized.ok || !hooksConfig.agentPolicy.knownAgentIds.has(requestedAgentId)) {
      return {
        ok: false,
        code: "unknown-agent",
        agentId: requestedAgentId,
        error: `unknown agentId "${requestedAgentId}"`,
      };
    }
    selectedAgentId = requestedAgentId;
  }
  const resolvedAgentId = selectedAgentId ?? hooksConfig.agentPolicy.defaultAgentId;
  const persistedOwner = hooksConfig.agentPolicy.globalSessionStoreOwner;
  if (persistedOwner.kind === "retired") {
    return {
      ok: false,
      code: "owner-retired",
      ownerAgentId: persistedOwner.agentId,
      error: `global session-store owner "${persistedOwner.agentId}" is no longer configured; restore that agent or update agents.defaults.sessionStore.agentId`,
    };
  }
  if (
    persistedOwner.kind === "configured" &&
    selectedAgentId &&
    selectedAgentId !== persistedOwner.agentId
  ) {
    return {
      ok: false,
      code: "owner-conflict",
      agentId: selectedAgentId,
      ownerAgentId: persistedOwner.agentId,
      error: `agentId "${selectedAgentId}" conflicts with global session-store owner "${persistedOwner.agentId}"; use agentId "${persistedOwner.agentId}" or update agents.defaults.sessionStore.agentId`,
    };
  }
  const effectiveAgentId =
    persistedOwner.kind === "configured" ? persistedOwner.agentId : resolvedAgentId;
  if (!effectiveAgentId) {
    return {
      ok: false,
      code: "agent-required",
      error: "agentId is required when multiple agents are configured",
    };
  }
  return {
    ok: true,
    ...(selectedAgentId ? { selectedAgentId } : {}),
    effectiveAgentId,
  };
}

export function isHookAgentAllowed(
  hooksConfig: { agentPolicy: HookAgentPolicyResolved },
  effectiveAgentId: string,
): boolean {
  const allowed = hooksConfig.agentPolicy.allowedAgentIds;
  if (allowed === undefined) {
    return true;
  }
  return allowed.has(effectiveAgentId);
}
