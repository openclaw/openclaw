import {
  listAgentIds,
  resolveAmbientOwnerAgentId,
  tryResolveAmbientOwnerAgentId,
} from "../../agents/agent-scope-config.js";
import {
  buildAgentMainSessionKey,
  normalizeAgentId,
  normalizeMainKey,
  resolveAgentIdFromSessionKey,
} from "../../routing/session-key.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { resolveCanonicalMainSessionKey } from "./main-session-key.js";
import { resolvePersistedSessionStoreOwnerForKey } from "./session-store-owner.js";
import type { SessionScope } from "./types.js";

const FALLBACK_DEFAULT_AGENT_ID = "main";
export const SESSION_ROUTING_CHANGED_ERROR_REASON = "session-routing-changed";

export function resolveMainSessionKey(cfg: OpenClawConfig): string {
  return resolveCanonicalMainSessionKey({
    agentId: resolveAmbientOwnerAgentId(cfg, undefined, {
      surface: "main-session routing",
      hint: "Pass an explicit agent/session key instead of the unscoped main alias.",
    }),
    mainKey: cfg.session?.mainKey,
    sessionScope: cfg.session?.scope,
  });
}

export function resolveSystemMainSessionTarget(
  cfg: OpenClawConfig,
  surfaceAgentId?: string,
): {
  agentId: string;
  sessionKey: string;
} {
  const agentId = resolveAmbientOwnerAgentId(cfg, surfaceAgentId);
  return {
    agentId,
    sessionKey: resolveCanonicalMainSessionKey({
      agentId,
      mainKey: cfg.session?.mainKey,
      sessionScope: cfg.session?.scope,
    }),
  };
}

export function resolveSystemMainSessionKey(cfg: OpenClawConfig): string {
  return resolveSystemMainSessionTarget(cfg).sessionKey;
}

export function resolveSessionRoutingContract(cfg: OpenClawConfig): string {
  const scope = cfg?.session?.scope ?? "per-sender";
  const persistedOwner =
    scope === "global"
      ? resolvePersistedSessionStoreOwnerForKey(cfg, "global")
      : ({ kind: "none" } as const);
  const routingOwner =
    persistedOwner.kind === "configured"
      ? persistedOwner.agentId
      : persistedOwner.kind === "retired"
        ? `retired:${persistedOwner.agentId}`
        : (tryResolveAmbientOwnerAgentId(cfg) ??
          (cfg.agents?.ownership === "explicit" ? "unowned" : (listAgentIds(cfg)[0] ?? "main")));
  return [scope, normalizeMainKey(cfg?.session?.mainKey), routingOwner].join("|");
}

export { resolveAgentIdFromSessionKey };

export function resolveAgentMainSessionKey(params: {
  cfg?: { session?: { mainKey?: string } };
  agentId: string;
}): string {
  return buildAgentMainSessionKey({
    agentId: params.agentId,
    mainKey: params.cfg?.session?.mainKey,
  });
}

export function resolveExplicitAgentSessionKey(params: {
  cfg?: { session?: { scope?: SessionScope; mainKey?: string } };
  agentId?: string | null;
}): string | undefined {
  const agentId = params.agentId?.trim();
  if (!agentId) {
    return undefined;
  }
  return resolveAgentMainSessionKey({ cfg: params.cfg, agentId });
}

export function canonicalizeMainSessionAlias(params: {
  cfg?: { session?: { scope?: SessionScope; mainKey?: string } };
  agentId: string;
  sessionKey: string;
}): string {
  const raw = params.sessionKey.trim();
  if (!raw) {
    return raw;
  }

  const mainKey = normalizeMainKey(params.cfg?.session?.mainKey);
  if (
    raw !== "main" &&
    raw !== mainKey &&
    !raw.endsWith(":main") &&
    !(raw.endsWith(mainKey) && raw[raw.length - mainKey.length - 1] === ":")
  ) {
    return raw;
  }
  const agentId = normalizeAgentId(params.agentId);
  const agentMainSessionKey = buildAgentMainSessionKey({ agentId, mainKey });
  const agentMainAliasKey = buildAgentMainSessionKey({ agentId, mainKey: "main" });

  const legacyMainKey = buildAgentMainSessionKey({ agentId: FALLBACK_DEFAULT_AGENT_ID, mainKey });
  const legacyMainAliasKey = buildAgentMainSessionKey({
    agentId: FALLBACK_DEFAULT_AGENT_ID,
    mainKey: "main",
  });

  const isMainAlias =
    raw === "main" ||
    raw === mainKey ||
    raw === agentMainSessionKey ||
    raw === agentMainAliasKey ||
    raw === legacyMainKey ||
    raw === legacyMainAliasKey;

  if (params.cfg?.session?.scope === "global" && isMainAlias) {
    return "global";
  }
  if (isMainAlias) {
    return agentMainSessionKey;
  }
  return raw;
}
