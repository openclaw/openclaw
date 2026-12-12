import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { scanDoctorSessionEntriesStrict } from "../config/sessions/session-accessor.js";
import { resolvePersistedSessionStoreOwner } from "../config/sessions/session-store-owner.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { find as findWorkerPlacement } from "../gateway/worker-environments/placement-row-codec.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { withExistingOpenClawStateDatabaseReadOnly } from "../state/openclaw-state-db-readonly.js";

/** Visit one agent's local sessions without creating an absent database or retaining its rows. */
export function hasLocalDoctorSession(
  params: { cfg: OpenClawConfig; agentId: string; env?: NodeJS.ProcessEnv },
  matches: (row: { sessionKey: string; entry: SessionEntry }) => boolean,
): boolean {
  const { agentId, env } = params;
  const scope = {
    agentId,
    env,
    storePath: resolveSessionStorePathCore(params.cfg.session?.store, { agentId, env }),
  };
  const sharedOwner = resolvePersistedSessionStoreOwner(params.cfg);
  const unqualifiedOwner =
    sharedOwner.kind === "retired"
      ? undefined
      : sharedOwner.kind === "configured"
        ? sharedOwner.agentId
        : agentId;
  const scan = (isRemote: (sessionId: string) => boolean) => {
    let matched = false;
    scanDoctorSessionEntriesStrict(scope, ({ sessionKey, entry }) => {
      if (
        !matched &&
        (parseAgentSessionKey(sessionKey)?.agentId ?? unqualifiedOwner) === agentId &&
        !isIncognitoSessionKey(sessionKey) &&
        !entry.incognito &&
        entry.archivedAt === undefined
      ) {
        // The plugin needs routing and policy, not prompts, participants, or conversation data.
        matched =
          matches({
            sessionKey,
            entry: {
              sessionId: entry.sessionId,
              updatedAt: entry.updatedAt,
              providerOverride: entry.providerOverride,
              modelOverride: entry.modelOverride,
              modelOverrideSource: entry.modelOverrideSource,
              modelOverrideRouteResolution: entry.modelOverrideRouteResolution,
              modelOverrideFallbackOriginProvider: entry.modelOverrideFallbackOriginProvider,
              modelOverrideFallbackOriginModel: entry.modelOverrideFallbackOriginModel,
              modelSelectionLocked: entry.modelSelectionLocked,
              agentHarnessId: entry.agentHarnessId,
              agentRuntimeOverride: entry.agentRuntimeOverride,
              pluginOwnerId: entry.pluginOwnerId,
              permissionMode: entry.permissionMode,
              sessionRoot: entry.sessionRoot,
              execHost: entry.execHost,
              execNode: entry.execNode,
              sandbox: entry.sandbox,
              sandboxMode: entry.sandboxMode,
              deviceFolder: entry.deviceFolder,
            },
          }) && !isRemote(entry.sessionId);
      }
    });
    return matched;
  };
  const found = withExistingOpenClawStateDatabaseReadOnly(
    ({ db }) =>
      scan((sessionId) => {
        const placement = findWorkerPlacement(db, sessionId);
        return Boolean(placement && placement.state !== "local" && placement.state !== "reclaimed");
      }),
    { env },
  );
  // Fresh installs can have an agent store but no shared placement database yet.
  return found ?? scan(() => false);
}
