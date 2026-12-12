import { formatErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  GATEWAY_CLIENT_IDS,
  normalizeGatewayClientId,
} from "../../../packages/gateway-protocol/src/client-info.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { GatewayClientRequestError } from "../../gateway/client.js";
import {
  listSpawnedSessionKeysWithResult,
  logSessionOwnershipLookupFailure,
  lookupFailedDenialMessage,
  lookupFailedOperationMessage,
  sessionOwnershipLookupFailure,
  type SessionOwnershipLookupFailure,
} from "../../plugin-sdk/session-visibility-internal.js";
import {
  isAcpSessionKey,
  isIncognitoSessionKey,
  normalizeAgentId,
  normalizeMainKey,
  parseAgentSessionKey,
} from "../../routing/session-key.js";
import { looksLikeSessionId } from "../../sessions/session-id.js";
import {
  callAgentToolGatewayRequest,
  type AgentToolGatewayRequestCaller as GatewayCaller,
} from "./in-process-gateway.js";
import { isPrivateSessionHiddenFromRequester } from "./sessions-private-target.js";

const CURRENT_SESSION_CLIENT_ALIAS_IDS = new Set<string>([
  GATEWAY_CLIENT_IDS.TUI,
  GATEWAY_CLIENT_IDS.CLI,
  GATEWAY_CLIENT_IDS.WEBCHAT_UI,
  GATEWAY_CLIENT_IDS.CONTROL_UI,
  GATEWAY_CLIENT_IDS.MACOS_APP,
  GATEWAY_CLIENT_IDS.IOS_APP,
  GATEWAY_CLIENT_IDS.ANDROID_APP,
]);

export function resolveMainSessionAlias(cfg: OpenClawConfig) {
  const mainKey = normalizeMainKey(cfg.session?.mainKey);
  const scope = cfg.session?.scope ?? "per-sender";
  const alias = scope === "global" ? "global" : mainKey;
  return { mainKey, alias, scope };
}

export function resolveDisplaySessionKey(params: { key: string; alias: string; mainKey: string }) {
  return params.key === params.alias || params.key === params.mainKey ? "main" : params.key;
}

export function isSessionToolMainAlias(key: string, context: { mainKey: string; alias: string }) {
  return key === "main" || key === "global" || key === context.mainKey || key === context.alias;
}

export function resolveInternalSessionKey(params: {
  key: string;
  alias: string;
  requesterInternalKey?: string;
}) {
  if (params.key === "current") {
    return params.requesterInternalKey ?? params.key;
  }
  if (params.key === "main") {
    return params.alias;
  }
  return params.key;
}

export function resolveCurrentSessionClientAlias(params: {
  key: string;
  requesterInternalKey?: string;
}): string | undefined {
  const requesterKey = normalizeOptionalString(params.requesterInternalKey);
  if (!requesterKey) {
    return undefined;
  }
  const clientId = normalizeGatewayClientId(params.key);
  if (!clientId || !CURRENT_SESSION_CLIENT_ALIAS_IDS.has(clientId)) {
    return undefined;
  }
  // UI/client labels can appear next to the real session key in status text.
  // Treat them as the current requester instead of probing them as sessionIds.
  return requesterKey;
}

export function isExpectedSessionLookupMiss(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes("No session found") &&
    (!(error instanceof GatewayClientRequestError) || error.gatewayCode === "INVALID_REQUEST")
  );
}

function isUnsupportedSpawnedSessionResolve(error: unknown): boolean {
  return (
    error instanceof GatewayClientRequestError &&
    error.gatewayCode === "INVALID_REQUEST" &&
    error.message === "unknown method: sessions.resolve"
  );
}

export async function lookupRequesterSessionOwnership(params: {
  requesterSessionKey: string;
  requesterAgentId: string;
  targetSessionKey: string;
  targetAgentId?: string;
  callGateway?: GatewayCaller;
}): Promise<Result<boolean, SessionOwnershipLookupFailure>> {
  if (
    params.requesterSessionKey === params.targetSessionKey &&
    params.targetAgentId === params.requesterAgentId
  ) {
    return ok(true);
  }
  const gatewayCall = params.callGateway ?? callAgentToolGatewayRequest;
  try {
    const resolved = await requestResolvedSession(
      {
        key: params.targetSessionKey,
        agentId: params.targetAgentId,
        spawnedBy: params.requesterSessionKey,
        allowMissing: true,
      },
      gatewayCall,
    );
    return ok(
      resolved?.key === params.targetSessionKey &&
        (resolved.agentId ?? parseAgentSessionKey(resolved.key)?.agentId) ===
          (params.targetAgentId ?? params.requesterAgentId),
    );
  } catch (error) {
    if (isExpectedSessionLookupMiss(error)) {
      return ok(false);
    }
    if (isUnsupportedSpawnedSessionResolve(error)) {
      // Older gateways may lack the exact spawned-session selector. Preserve
      // their list-based contract without hiding operational resolver failures.
      const listed = await listSpawnedSessionKeysWithResult({
        requesterSessionKey: params.requesterSessionKey,
        callGateway: gatewayCall,
      });
      return listed.ok
        ? ok(
            params.targetAgentId === params.requesterAgentId &&
              listed.value.has(params.targetSessionKey),
          )
        : err(listed.error);
    }
    return err(sessionOwnershipLookupFailure(error));
  }
}

function looksLikeSessionKey(value: string): boolean {
  const raw = normalizeOptionalString(value) ?? "";
  return (
    raw === "main" ||
    raw === "global" ||
    raw === "unknown" ||
    raw === "current" ||
    isAcpSessionKey(raw) ||
    raw.startsWith("agent:") ||
    raw.startsWith("cron:") ||
    raw.startsWith("hook:") ||
    raw.startsWith("node-") ||
    raw.startsWith("node:") ||
    raw.includes(":group:") ||
    raw.includes(":channel:")
  );
}

export function shouldResolveSessionIdInput(value: string): boolean {
  return looksLikeSessionId(value) || !looksLikeSessionKey(value);
}

type SessionReferenceResolution =
  | {
      ok: true;
      agentId?: string;
      key: string;
      displayKey: string;
      resolvedViaSessionId: boolean;
      requesterOwned: boolean;
    }
  | { ok: false; status: "error" | "forbidden"; error: string; notFound?: boolean };

type SessionReferenceAction = "history" | "send" | "status" | "list" | "search";

async function requestResolvedSession(
  params: Record<string, unknown> & { allowMissing?: boolean },
  callGateway: GatewayCaller,
): Promise<{ agentId?: string; key: string } | undefined> {
  let result: { agentId?: unknown; key?: unknown } | undefined;
  try {
    result = await callGateway<{ agentId?: unknown; key?: unknown }>({
      method: "sessions.resolve",
      params,
    });
  } catch (error) {
    const olderGatewayRejectedProbe =
      params.allowMissing === true &&
      error instanceof GatewayClientRequestError &&
      error.gatewayCode === "INVALID_REQUEST" &&
      error.message.includes("invalid sessions.resolve params") &&
      error.message.includes("unexpected property 'allowMissing'");
    if (!olderGatewayRejectedProbe) {
      throw error;
    }
    // Protocol v4 gateways predating allowMissing reject the additive field.
    // Retry without it for mixed-version correctness; remove at the next protocol break.
    const legacyParams: Record<string, unknown> = { ...params };
    delete legacyParams.allowMissing;
    result = await callGateway<{ agentId?: unknown; key?: unknown }>({
      method: "sessions.resolve",
      params: legacyParams,
    });
  }
  const key = normalizeOptionalString(result?.key);
  if (!key) {
    return undefined;
  }
  const agentId = normalizeOptionalString(result?.agentId);
  return { key, ...(agentId ? { agentId } : {}) };
}

function buildSessionResolveQuery(params: {
  input: string;
  kind: "key" | "sessionId";
  agentId?: string;
  requesterInternalKey?: string;
  restrictToSpawned: boolean;
  allowMissing?: boolean;
}): Record<string, unknown> & { allowMissing?: boolean } {
  return {
    [params.kind]: params.input,
    agentId: params.agentId,
    spawnedBy: params.restrictToSpawned ? params.requesterInternalKey : undefined,
    ...(params.kind === "sessionId"
      ? {
          includeGlobal: !params.restrictToSpawned,
          includeUnknown: !params.restrictToSpawned,
        }
      : {}),
    ...(params.allowMissing ? { allowMissing: true } : {}),
  };
}

export async function resolveSessionReference(params: {
  action: SessionReferenceAction;
  sessionKey: string;
  /** Owner already selected for literal key lookup; session-id lookup remains cross-agent. */
  keyAgentId?: string;
  agentId?: string;
  alias: string;
  mainKey: string;
  requesterInternalKey?: string;
  restrictToSpawned: boolean;
  callGateway?: GatewayCaller;
}): Promise<SessionReferenceResolution> {
  const gatewayCall = params.callGateway ?? callAgentToolGatewayRequest;
  const failedLookup = (failure: SessionOwnershipLookupFailure): SessionReferenceResolution => {
    logSessionOwnershipLookupFailure({
      requesterSessionKey: params.requesterInternalKey ?? "unknown",
      failure,
    });
    return {
      ok: false,
      status: params.restrictToSpawned ? "forbidden" : "error",
      error: params.restrictToSpawned
        ? lookupFailedDenialMessage(params.action, failure.kind)
        : lookupFailedOperationMessage(params.action, failure.kind),
    };
  };
  const rawInput =
    resolveCurrentSessionClientAlias({
      key: params.sessionKey,
      requesterInternalKey: params.requesterInternalKey,
    }) ?? params.sessionKey.trim();
  const raw =
    rawInput === "current" && params.requesterInternalKey ? params.requesterInternalKey : rawInput;
  if (shouldResolveSessionIdInput(raw)) {
    // Prefer key resolution to avoid misclassifying custom keys as sessionIds.
    for (const kind of ["key", "sessionId"] as const) {
      try {
        const resolved = await requestResolvedSession(
          buildSessionResolveQuery({
            input: raw,
            kind,
            agentId:
              kind === "key"
                ? (parseAgentSessionKey(raw)?.agentId ?? params.keyAgentId ?? params.agentId)
                : params.agentId,
            requesterInternalKey: params.requesterInternalKey,
            restrictToSpawned: params.restrictToSpawned,
          }),
          gatewayCall,
        );
        if (resolved) {
          return {
            ok: true,
            ...resolved,
            displayKey: resolveDisplaySessionKey({
              key: resolved.key,
              alias: params.alias,
              mainKey: params.mainKey,
            }),
            resolvedViaSessionId: kind === "sessionId",
            requesterOwned: params.restrictToSpawned,
          };
        }
      } catch (error) {
        if (!isExpectedSessionLookupMiss(error)) {
          return failedLookup(sessionOwnershipLookupFailure(error));
        }
      }
    }
    return {
      ok: false,
      status: params.restrictToSpawned ? "forbidden" : "error",
      notFound: true,
      error: params.restrictToSpawned
        ? `Session not visible from this sandboxed agent session: ${raw}`
        : `Session not found: ${raw} (use the full sessionKey from sessions_list)`,
    };
  }

  const resolvedKey = resolveInternalSessionKey({
    key: raw,
    alias: params.alias,
    requesterInternalKey: params.requesterInternalKey,
  });
  const semanticAliasAgentId =
    params.agentId ??
    (rawInput === "current"
      ? (parseAgentSessionKey(resolvedKey)?.agentId ?? params.keyAgentId)
      : rawInput === "main" || rawInput === params.mainKey
        ? params.keyAgentId
        : undefined);
  const displayKey = resolveDisplaySessionKey({
    key: resolvedKey,
    alias: params.alias,
    mainKey: params.mainKey,
  });
  return {
    ok: true,
    ...(semanticAliasAgentId ? { agentId: semanticAliasAgentId } : {}),
    key: resolvedKey,
    displayKey,
    resolvedViaSessionId: false,
    requesterOwned:
      resolvedKey === params.requesterInternalKey &&
      (!semanticAliasAgentId ||
        semanticAliasAgentId ===
          (parseAgentSessionKey(params.requesterInternalKey ?? "")?.agentId ?? params.keyAgentId)),
  };
}

export async function resolveVisibleSessionReference(params: {
  action: SessionReferenceAction;
  cfg: OpenClawConfig;
  resolvedSession: Extract<SessionReferenceResolution, { ok: true }>;
  requesterSessionKey: string;
  requesterAgentId: string;
  restrictToSpawned: boolean;
  visibilitySessionKey: string;
  allowMissingKey?: boolean;
  concealResolutionError?: string;
  callGateway?: GatewayCaller;
}) {
  let resolvedKey = params.resolvedSession.key;
  let resolvedAgentId =
    params.resolvedSession.agentId ?? parseAgentSessionKey(resolvedKey)?.agentId;
  let displayKey = params.resolvedSession.displayKey;
  let missing = false;
  const requesterOwnedByResolution = params.resolvedSession.requesterOwned;
  const invisible = () => ({
    ok: false as const,
    status: "forbidden" as const,
    error: `Session not visible from session tools: ${params.visibilitySessionKey}`,
    displayKey,
  });
  // Cross-session tools persist their results into the caller transcript; an
  // incognito target must remain unreachable even from an incognito requester.
  if (isIncognitoSessionKey(resolvedKey)) {
    return invisible();
  }
  const input = params.visibilitySessionKey.trim();
  const isExplicitKey =
    !params.resolvedSession.resolvedViaSessionId &&
    input !== "current" &&
    input !== "main" &&
    input !== "global" &&
    input !== "unknown" &&
    !shouldResolveSessionIdInput(input);
  if (
    isExplicitKey &&
    !params.restrictToSpawned &&
    (params.action === "history" || params.action === "send")
  ) {
    try {
      // An agent-qualified key already selects its owner; repeating the same id
      // only re-gates the request against the native roster and rejects
      // configured ACP store owners. Keep the id when it adds a check
      // the key cannot perform: unqualified keys or a genuine owner mismatch.
      const keyAgentId = parseAgentSessionKey(resolvedKey)?.agentId;
      const probeAgentId =
        keyAgentId &&
        resolvedAgentId &&
        normalizeAgentId(keyAgentId) === normalizeAgentId(resolvedAgentId)
          ? undefined
          : resolvedAgentId;
      const resolved = await requestResolvedSession(
        buildSessionResolveQuery({
          input: resolvedKey,
          kind: "key",
          agentId: probeAgentId,
          requesterInternalKey: params.requesterSessionKey,
          restrictToSpawned: params.restrictToSpawned,
          allowMissing: params.allowMissingKey,
        }),
        params.callGateway ?? callAgentToolGatewayRequest,
      );
      if (resolved) {
        resolvedKey = resolved.key;
        resolvedAgentId = resolved.agentId ?? parseAgentSessionKey(resolved.key)?.agentId;
        displayKey = resolved.key;
      } else if (params.allowMissingKey) {
        missing = true;
      }
    } catch (error) {
      return {
        ok: false as const,
        status: params.concealResolutionError ? ("forbidden" as const) : ("error" as const),
        error:
          params.concealResolutionError ||
          formatErrorMessage(error) ||
          `Session not found: ${params.visibilitySessionKey} (use the full sessionKey from sessions_list)`,
        displayKey,
      };
    }
  }
  if (
    isIncognitoSessionKey(resolvedKey) ||
    (await isPrivateSessionHiddenFromRequester({
      cfg: params.cfg,
      targetKey: resolvedKey,
      requesterKey: params.requesterSessionKey,
      fallbackAgentId: resolvedAgentId ?? params.requesterAgentId,
    }))
  ) {
    return invisible();
  }
  return {
    ok: true as const,
    ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
    key: resolvedKey,
    displayKey,
    requesterOwned:
      requesterOwnedByResolution ||
      (params.requesterSessionKey === resolvedKey && resolvedAgentId === params.requesterAgentId),
    ...(missing ? { missing: true as const } : {}),
  };
}
