import {
  readAgentConfigEntry,
  resolveAgentWorkspaceDir,
  resolveEffectiveAgentDir,
  tryResolveLegacyDataOwnerAgentId,
  withAgentRosterFactsBatch,
} from "../../agents/agent-scope-config.js";
import { listAgentIds } from "../../agents/agent-scope.js";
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
import { resolveOAuthDir } from "../../config/paths.js";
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
  authScope: ReturnType<typeof prepareModelListScope>;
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

function prepareModelListScope(config: OpenClawConfig, agentId: string, inherited: boolean) {
  const parent = (cfg: OpenClawConfig) =>
    inherited ? resolveLegacyInheritedAuthAgentId(cfg) : undefined;
  const identity = (cfg: OpenClawConfig) => {
    const inheritedId = parent(cfg);
    return JSON.stringify([
      resolveEffectiveAgentDir(cfg, agentId),
      resolveAgentWorkspaceDir(cfg, agentId),
      inheritedId,
      inheritedId && resolveEffectiveAgentDir(cfg, inheritedId),
      resolveStateDir(),
      resolveOAuthDir(),
      process.env.OPENCLAW_AGENT_DIR,
      process.env.OPENCLAW_SUPERVISOR_MODE,
    ]);
  };
  const inputs = (cfg: OpenClawConfig) => {
    const agent = readAgentConfigEntry(cfg, agentId);
    if (!agent) {
      return undefined;
    }
    const inheritedId = parent(cfg);
    return JSON.stringify([
      agent.agentDir,
      agent.workspace,
      !agent.workspace?.trim() && [
        cfg.agents?.defaults?.workspace,
        tryResolveLegacyDataOwnerAgentId(cfg) === agentId,
        process.env.OPENCLAW_WORKSPACE_DIR,
      ],
      inheritedId,
      inheritedId && readAgentConfigEntry(cfg, inheritedId)?.agentDir,
      ...stateDirectoryEnvironmentKeys.map((key) => process.env[key]),
      process.env.OPENCLAW_AGENT_DIR,
      process.env.OPENCLAW_OAUTH_DIR,
      process.env.OPENCLAW_SUPERVISOR_MODE,
    ]);
  };
  const key = identity(config);
  let accepted = inputs(config);
  let removed = accepted === undefined;
  return {
    key,
    publish: (current: OpenClawConfig) => {
      if (removed) {
        return false;
      }
      const active = accepted !== undefined;
      const next = inputs(current);
      removed = next === undefined;
      accepted = !removed && identity(current) === key ? next : undefined;
      return active && accepted === undefined;
    },
    matches: (current: OpenClawConfig) => accepted !== undefined && accepted === inputs(current),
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
          const authScope = prepareModelListScope(config, agentId, Boolean(owner.inheritedAuthDir));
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
                authScope.matches(current) ? readAuthStore() : undefined,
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
      : left.authScope.key === right.authScope.key &&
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
