import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";
import { normalizeLowercaseStringOrEmpty as normalizeMarker } from "@openclaw/normalization-core/string-coerce";
import { normalizeAgentId } from "../routing/session-key.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import type { TuiSessionList } from "./tui-backend.js";
import { TUI_LAST_SESSION_STATE_KEY_PREFIX } from "./tui-last-session.contract.js";
import { matchesOwnedTuiSession } from "./tui-session-events.js";
import type { SessionScope } from "./tui-types.js";

function stateDatabaseOptions(stateDir?: string) {
  return stateDir
    ? { env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } }
    : { env: process.env };
}

export function buildTuiLastSessionScopeKey(params: {
  connectionUrl: string;
  agentId: string;
  sessionScope: SessionScope;
}): string {
  const agentId = normalizeAgentId(params.agentId);
  const connectionUrl = params.connectionUrl.trim() || "local";
  return sha256HexPrefixCore(`${params.sessionScope}\n${agentId}\n${connectionUrl}`, 32);
}

function isHeartbeatSessionKey(sessionKey: string): boolean {
  return normalizeMarker(sessionKey).endsWith(":heartbeat");
}

function isHeartbeatLikeTuiSession(session: TuiSessionList["sessions"][number]): boolean {
  if (isHeartbeatSessionKey(session.key)) {
    return true;
  }
  const markers = [
    session.provider,
    session.lastProvider,
    session.lastChannel,
    session.lastTo,
    session.origin?.provider,
    session.origin?.surface,
    session.origin?.label,
  ];
  return markers.some((marker) => normalizeMarker(marker) === "heartbeat");
}

export async function readTuiLastSessionKey(params: {
  scopeKey: string;
  stateDir?: string;
}): Promise<string | null | undefined> {
  const { executeExistingOpenClawStateRead } =
    await import("../state/openclaw-state-db-readonly.js");
  const result = await executeExistingOpenClawStateRead(stateDatabaseOptions(params.stateDir), {
    type: "tui.lastSession.read",
    stateKey: `${TUI_LAST_SESSION_STATE_KEY_PREFIX}${params.scopeKey}`,
  });
  if (!result?.row) {
    return null;
  }
  const stored = safeParseJson(result.row.value_json);
  if (typeof stored !== "string") {
    return undefined;
  }
  const rememberedKey = stored.trim();
  return rememberedKey && !isHeartbeatSessionKey(rememberedKey) ? rememberedKey : null;
}

export async function writeTuiLastSessionKey(params: {
  scopeKey: string;
  sessionKey: string;
  stateDir?: string;
}): Promise<void> {
  const sessionKey = params.sessionKey.trim();
  if (!sessionKey || sessionKey === "unknown" || isHeartbeatSessionKey(sessionKey)) {
    return;
  }
  const [
    { ensureGatewayServiceInstallationReady },
    { captureOpenClawStateWorkerContext },
    { executeOpenClawStateWorker },
  ] = await Promise.all([
    import("../infra/gateway-service-installation-context.js"),
    import("../state/openclaw-state-worker-context.js"),
    import("../state/openclaw-state-worker-store.js"),
  ]);
  await ensureGatewayServiceInstallationReady();
  await executeOpenClawStateWorker(
    captureOpenClawStateWorkerContext(stateDatabaseOptions(params.stateDir)),
    {
      type: "tui.lastSession.write",
      input: { scopeKey: params.scopeKey, sessionKey },
    },
  );
}

export function createRememberSessionKeyWriter(params: {
  buildScopeKey: (sessionKey: string) => string;
  reportFailure: (message: string) => void;
  write: typeof writeTuiLastSessionKey;
}) {
  const work = new AsyncWorkScope();
  let failureReported = false;
  return {
    remember: (sessionKey: string): Promise<void> => {
      const trimmed = sessionKey.trim();
      if (work.isClosing || !trimmed || trimmed === "unknown") {
        return Promise.resolve();
      }
      const scopeKey = params.buildScopeKey(trimmed);
      return work.track(async () => {
        try {
          await params.write({ scopeKey, sessionKey: trimmed });
        } catch (err) {
          if (!failureReported) {
            failureReported = true;
            params.reportFailure(err instanceof Error ? err.message : String(err));
          }
        }
      });
    },
    close: () => work.drain(),
  };
}

export async function clearTuiLastSessionPointers(params: {
  sessionKeys: ReadonlySet<string>;
  stateDir?: string;
}): Promise<number> {
  if (params.sessionKeys.size === 0) {
    return 0;
  }
  const retiredSessionKeys = [...params.sessionKeys];
  const options = stateDatabaseOptions(params.stateDir);
  const [
    { ensureGatewayServiceInstallationReady },
    { captureOpenClawStateWorkerContext },
    { runOpenClawStateWorkerOperation },
  ] = await Promise.all([
    import("../infra/gateway-service-installation-context.js"),
    import("../state/openclaw-state-worker-context.js"),
    import("../state/openclaw-state-worker-store.js"),
  ]);
  await ensureGatewayServiceInstallationReady();
  const context = captureOpenClawStateWorkerContext(options);
  return (
    (await runOpenClawStateWorkerOperation(
      context,
      (scope) =>
        scope.execute({
          type: "tui.lastSession.clear",
          input: { retiredSessionKeys },
        }),
      { existingOnly: true },
    )) ?? 0
  );
}

export function resolveRememberedTuiSessionKey(params: {
  rememberedKey: string | null | undefined;
  currentAgentId: string;
  sessions: TuiSessionList["sessions"];
}): string | null {
  const rememberedKey = params.rememberedKey?.trim();
  if (!rememberedKey) {
    return null;
  }
  if (isHeartbeatSessionKey(rememberedKey)) {
    return null;
  }
  const currentAgentId = normalizeAgentId(params.currentAgentId);
  const match = params.sessions.find(
    (session) =>
      !isHeartbeatLikeTuiSession(session) &&
      matchesOwnedTuiSession(
        rememberedKey,
        currentAgentId,
        { sessionKey: session.key },
        currentAgentId,
      ),
  );
  return match?.key ?? null;
}
