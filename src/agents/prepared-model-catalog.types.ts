import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import type { PreparedAgentCredentialModes } from "./agent-auth-credential-modes.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import type { AgentRuntimeTransport } from "./runtime-plan/types.js";

export type PublishedModelCatalogOwnerCandidate = Readonly<{
  catalogOwner: Readonly<{ agentId: string; workspaceDir: string }> | undefined;
  settingsTransport?: AgentRuntimeTransport;
  agentId?: string;
  agentDir: string;
  workspaceDir?: string;
  config: OpenClawConfig;
  observationConfig: OpenClawConfig;
  authModes: PreparedAgentCredentialModes;
  authStore?: AuthProfileStore;
  metadataSnapshot: PluginMetadataSnapshot;
  pluginRegistry?: PluginRegistry;
  isCurrent: () => boolean;
  modelCatalog: ModelCatalogSnapshot;
  accountCatalog?: import("./prepared-model-runtime-auth.js").PreparedAccountCatalogAccess;
}>;

export type ResolvedPublishedModelCatalogOwner = Readonly<
  PublishedModelCatalogOwnerCandidate & {
    catalogOwner: NonNullable<PublishedModelCatalogOwnerCandidate["catalogOwner"]>;
    agentId: string;
    workspaceDir: string;
    authStore: AuthProfileStore;
  }
>;
