import {
  readAgentConfigEntry,
  resolveEffectiveAgentDir,
  tryResolveLegacyDataOwnerAgentId,
  withAgentRosterFactsBatch,
} from "../../agents/agent-scope-config.js";
import { listAgentIds, resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import {
  getRuntimeAuthProfileStoreCatalogRevision,
  getRuntimeAuthProfileStoreMetadataRevision,
  prepareRuntimeAuthProfileStoreSnapshotReader,
} from "../../agents/auth-profiles/runtime-snapshots.js";
import { resolveLegacyInheritedAuthAgentId } from "../../agents/legacy-inherited-auth-dir.js";
import {
  withPreparedModelRuntimeReadBatch,
  getPublishedPreparedModelCatalogOwnerSnapshot,
} from "../../agents/prepared-model-catalog.js";
import { getPreparedModelFullCatalogAuth } from "../../agents/prepared-model-runtime-auth.js";
import { PreparedModelRuntimeOwnerNotPublishedError } from "../../agents/prepared-model-runtime.errors.js";
import { resolveDefaultAgentWorkspaceDir } from "../../agents/workspace-default-path.js";
import { normalizeWorkspaceIdentityPath } from "../../agents/workspace-state-identity.js";
import { resolveRuntimeModelConfigCacheKey } from "../../config/runtime-snapshot.js";
import { resolveStateDir, stateDirectoryEnvironmentKeys } from "../../config/state-dir.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getActivePluginRegistryVersion } from "../../plugins/runtime.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { getSkillsSnapshotVersion } from "../../skills/runtime/refresh-state.js";
import { readAgentDatabaseReadAdmissionRefusal } from "../../state/agent-database-admission.js";
import type { ChatMetadataProjectionFacts } from "./chat-metadata-session-projection.js";

type PreparedAgentFacts = ChatMetadataProjectionFacts & {
  authStoreRevision: string;
  authCatalogRevision: string;
  catalogRefreshFailed: boolean;
  skillsVersion: number;
};

export type PreparedGenerationFacts = {
  config: OpenClawConfig;
  configKey: string;
  pluginRegistryVersion: number;
  agents: PreparedAgentFacts[];
};

type CapturedAgentFacts = PreparedAgentFacts & {
  authScope: string;
  readAuthStore: (config: OpenClawConfig) => ChatMetadataProjectionFacts["authStore"] | undefined;
};

export type CapturedGenerationFacts = Omit<PreparedGenerationFacts, "agents"> & {
  agents: CapturedAgentFacts[];
};

export class ChatMetadataStartingError extends PreparedModelRuntimeOwnerNotPublishedError {}

export class ChatMetadataSnapshotUnavailableError extends Error {
  constructor(message = "prepared chat metadata snapshot is unavailable") {
    super(message);
    this.name = "ChatMetadataSnapshotUnavailableError";
  }
}

export class ChatMetadataOwnerRetiredError extends ChatMetadataSnapshotUnavailableError {}

function directoryIdentity(raw: string | undefined) {
  const directory = raw?.trim();
  return directory ? normalizeWorkspaceIdentityPath(`${directory}/.`) : undefined;
}

function prepareModelListScope(
  config: OpenClawConfig,
  agentId: string,
  inherited: boolean,
  defaultWorkspace: string,
) {
  const agentDir = resolveEffectiveAgentDir({}, agentId);
  const inheritedDir = inherited
    ? resolveEffectiveAgentDir({}, resolveLegacyInheritedAuthAgentId(config))
    : undefined;
  const ownWorkspace = `${resolveStateDir()}/workspace-${agentId}`;
  return (current: OpenClawConfig) => {
    const agent = readAgentConfigEntry(current, agentId);
    const inheritedId = inherited ? resolveLegacyInheritedAuthAgentId(current) : undefined;
    const useDefault = tryResolveLegacyDataOwnerAgentId(current) === agentId;
    const fallback = current.agents?.defaults?.workspace?.trim();
    const workspace =
      agent?.workspace?.trim() || (fallback && (useDefault ? fallback : `${fallback}/${agentId}`));
    return JSON.stringify([
      Boolean(agent),
      directoryIdentity(agent?.agentDir?.trim() || agentDir),
      directoryIdentity(
        workspace ||
          (useDefault
            ? process.env.OPENCLAW_WORKSPACE_DIR?.trim() || defaultWorkspace
            : ownWorkspace),
      ),
      inheritedId,
      inheritedId &&
        directoryIdentity(
          readAgentConfigEntry(current, inheritedId)?.agentDir?.trim() || inheritedDir,
        ),
      ...stateDirectoryEnvironmentKeys.map((key) => process.env[key]),
      directoryIdentity(process.env.OPENCLAW_AGENT_DIR),
      directoryIdentity(process.env.OPENCLAW_OAUTH_DIR),
      process.env.OPENCLAW_SUPERVISOR_MODE,
    ]);
  };
}

export function assertPreparedAgentCurrent(agent: ChatMetadataProjectionFacts) {
  if (!agent.owner.isCurrent()) {
    throw new ChatMetadataOwnerRetiredError(
      `prepared chat metadata owner retired for agent "${agent.agentId}"`,
    );
  }
}

export function authStoresCurrent(facts: PreparedGenerationFacts) {
  let sharedRevision: number | undefined;
  return facts.agents.every(
    ({ owner, authStoreRevision }) =>
      authStoreRevision ===
      `${getRuntimeAuthProfileStoreMetadataRevision(owner.agentDir)}:${
        owner.inheritedAuthDir
          ? getRuntimeAuthProfileStoreMetadataRevision(owner.inheritedAuthDir)
          : (sharedRevision ??= getRuntimeAuthProfileStoreMetadataRevision())
      }`,
  );
}

export function captureGenerationFacts(config: OpenClawConfig): CapturedGenerationFacts {
  const defaultWorkspace = resolveDefaultAgentWorkspaceDir(
    Object.fromEntries(stateDirectoryEnvironmentKeys.map((key) => [key, process.env[key]])),
  );
  const agents = withPreparedModelRuntimeReadBatch(() =>
    withAgentRosterFactsBatch(config, () =>
      listAgentIds(config)
        .filter((agentId) => !readAgentDatabaseReadAdmissionRefusal(agentId))
        .flatMap((rawAgentId): CapturedAgentFacts[] => {
          const agentId = normalizeAgentId(rawAgentId);
          const owner = getPublishedPreparedModelCatalogOwnerSnapshot({ agentId, config });
          if (!owner) {
            return [];
          }
          const workspaceDir = owner.workspaceDir ?? resolveAgentWorkspaceDir(config, agentId);
          const scope = prepareModelListScope(
            config,
            agentId,
            Boolean(owner.inheritedAuthDir),
            defaultWorkspace,
          );
          const authScope = scope(config);
          const readAuthStore = prepareRuntimeAuthProfileStoreSnapshotReader(
            owner.agentDir,
            () => owner.inheritedAuthDir,
            process.env,
          );
          const fullModelCatalog = owner.readFullModelCatalog?.();
          const fullCatalogAuth = fullModelCatalog
            ? getPreparedModelFullCatalogAuth(fullModelCatalog)
            : undefined;
          if (fullModelCatalog && !fullCatalogAuth) {
            throw new Error("prepared full model catalog omitted its auth generation");
          }
          const catalog = fullModelCatalog ?? owner.modelCatalog;
          return [
            {
              agentId,
              owner,
              authScope,
              readAuthStore: (current) =>
                scope(current) === authScope ? readAuthStore() : undefined,
              authStore: fullCatalogAuth?.authStore ??
                readAuthStore() ?? { version: 1, profiles: {} },
              authModes: fullCatalogAuth?.authModes ?? owner.authModes,
              authStoreRevision: `${getRuntimeAuthProfileStoreMetadataRevision(owner.agentDir)}:${getRuntimeAuthProfileStoreMetadataRevision(owner.inheritedAuthDir)}`,
              authCatalogRevision: `${getRuntimeAuthProfileStoreCatalogRevision(owner.agentDir)}:${getRuntimeAuthProfileStoreCatalogRevision(owner.inheritedAuthDir)}`,
              modelCatalog: catalog,
              catalogRefreshFailed: catalog.refreshFailed === true,
              skillsVersion: getSkillsSnapshotVersion(workspaceDir),
            },
          ];
        }),
    ),
  );
  return {
    config,
    configKey: resolveRuntimeModelConfigCacheKey(config),
    pluginRegistryVersion: getActivePluginRegistryVersion(),
    agents,
  };
}

type FactsScope = "metadata" | "catalog" | "catalog-notification" | "auth" | "commands";

export function agentFactsMatch(
  left: CapturedAgentFacts | undefined,
  right: CapturedAgentFacts | undefined,
  scope: FactsScope,
): boolean {
  return Boolean(
    left &&
    right &&
    left.agentId === right.agentId &&
    (scope === "commands"
      ? left.skillsVersion === right.skillsVersion &&
        left.owner.workspaceDir === right.owner.workspaceDir
      : left.authScope === right.authScope &&
        left.owner.isCurrent === right.owner.isCurrent &&
        (scope === "catalog-notification"
          ? left.authCatalogRevision === right.authCatalogRevision
          : left.authStoreRevision === right.authStoreRevision) &&
        left.modelCatalog === right.modelCatalog &&
        (scope === "auth" || left.catalogRefreshFailed === right.catalogRefreshFailed) &&
        (scope !== "metadata" || left.skillsVersion === right.skillsVersion)),
  );
}

export function generationFactsMatch(
  left: CapturedGenerationFacts,
  right: CapturedGenerationFacts,
  scope: FactsScope = "metadata",
): boolean {
  if (
    left.configKey !== right.configKey ||
    left.pluginRegistryVersion !== right.pluginRegistryVersion ||
    left.agents.length !== right.agents.length
  ) {
    return false;
  }
  return left.agents.every((agent, index) => agentFactsMatch(agent, right.agents[index], scope));
}
