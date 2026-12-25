import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { NODE_WORKER_WORKSPACE_PREPARE_COMMAND } from "../../infra/node-commands.js";
import type { WorkerProfile } from "../../plugins/types.js";
import type { WorkerRetentionPolicy } from "../../plugins/worker-retention.types.js";
import type { EnvironmentRecipe } from "./environment-recipe.js";
import {
  WorkerPreparationTargetSchema,
  type WorkerRuntimePreparationIdentity,
  type WorkerPreparationArtifacts,
  type WorkerProjectPreparationIdentity,
} from "./preparation-identity.schema.js";
import type { WorkerProjectSnapshot } from "./workspace-git-base.js";

export type WorkerProviderPreparedIntent = {
  providerId: string;
  retainedPolicy?: WorkerRetentionPolicy;
  profileSnapshot: WorkerProfile &
    (
      | {
          project?: WorkerProjectSnapshot & { preparation?: WorkerProjectPreparationIdentity };
          runtimePreparation?: never;
        }
      | { project?: never; runtimePreparation: WorkerRuntimePreparationIdentity }
    );
};

export function createWorkerPreparationIdentity(params: {
  namespace: string;
  providerId: string;
  profileId: string;
  profileSnapshot: WorkerProfile;
  project?: WorkerProjectSnapshot;
  imageReserve?: true;
  target: WorkerProjectPreparationIdentity["target"];
  artifacts: WorkerPreparationArtifacts;
  setupRecipe?: string;
  runSetupScript?: boolean;
  recipe?: EnvironmentRecipe;
}): WorkerProjectPreparationIdentity {
  const artifacts = {
    ...params.artifacts,
    enabledPluginIds: [...new Set(params.artifacts.enabledPluginIds)].toSorted(),
    protocolFeatures: [...new Set(params.artifacts.protocolFeatures)].toSorted(),
  };
  const facts = {
    contractVersion: 2 as const,
    ...(params.setupRecipe ? { setupRecipe: params.setupRecipe } : {}),
    ...(params.recipe ? { recipe: params.recipe } : {}),
    ...(params.setupRecipe && params.runSetupScript === false
      ? { runSetupScript: false as const }
      : {}),
    target: WorkerPreparationTargetSchema.parse(params.target),
    artifacts,
  };
  const {
    os: _requestedOs,
    project: _project,
    runtimePreparation: _runtime,
    ...profile
  } = params.profileSnapshot;
  const compatibility = {
    contractVersion: facts.contractVersion,
    setupRecipe: facts.setupRecipe,
    runSetupScript: facts.runSetupScript,
    target: facts.target,
    namespace: params.namespace,
    providerId: params.providerId,
    profile: facts.target.profileKey ?? params.profileSnapshot.settings,
    project: params.project
      ? { key: params.project.key }
      : { source: params.imageReserve ? "image" : "empty" },
    workspaceProtocol: NODE_WORKER_WORKSPACE_PREPARE_COMMAND,
  };
  const digest = (value: unknown) => sha256Hex(stableStringify(value));
  return {
    key: digest({
      ...compatibility,
      artifacts,
      profileId: params.profileId,
      profile: {
        ...profile,
        machineClass: facts.target.machineClass,
        executionMode: params.profileSnapshot.executionMode ?? "worker-turn",
      },
    }),
    cacheKey: digest(compatibility),
    ...facts,
  };
}
