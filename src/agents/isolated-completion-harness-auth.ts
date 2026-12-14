import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { Model } from "../llm/types.js";
import { reconcileAuthProfileQuotaBlocks } from "./auth-profiles/usage.js";
import type { resolveModelAsync } from "./embedded-agent-runner/model.js";
import type { AgentHarness } from "./harness/types.js";
import { IsolatedCompletionError } from "./isolated-completion-error.js";
import { ensureAuthProfileStoreAsync } from "./model-auth.js";
import {
  createModelCatalogSnapshotView,
  listModelCatalogObservedRoutes,
} from "./model-catalog-view.js";
import { readAdmittedPublishedModelCatalog } from "./prepared-model-runtime.capture.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { prepareAgentRuntimeAuth } from "./runtime-plan/prepare-auth.js";
import type { PreparedAgentRuntimeAuthAttempt } from "./runtime-plan/types.js";

export type IsolatedHarnessAuth = {
  model: Model;
  store: Awaited<ReturnType<typeof ensureAuthProfileStoreAsync>>;
  attempts: readonly PreparedAgentRuntimeAuthAttempt[];
};

export async function prepareIsolatedHarnessAuth(params: {
  harness: Pick<AgentHarness, "id" | "authBootstrap">;
  provider: string;
  request: {
    model: string;
    authProfileId?: string;
    requiredAuthProfileId?: string;
    abortSignal?: AbortSignal;
  };
  context: { config: OpenClawConfig; agentId: string; agentDir: string; workspaceDir: string };
  snapshot: PreparedModelRuntimeSnapshot;
  resolveAuthorizedModel: typeof resolveModelAsync;
  assertCurrent: () => void;
}): Promise<IsolatedHarnessAuth> {
  const { harness, provider, request, context, snapshot, resolveAuthorizedModel, assertCurrent } =
    params;
  const { config, agentDir, workspaceDir } = context;
  const resolution = await resolveAuthorizedModel(provider, request.model, agentDir, config, {
    abortSignal: request.abortSignal,
    assertCurrent,
    selectedModelStores: true,
    preparedModelRuntime: snapshot,
    workspaceDir,
    authProfileId: request.authProfileId,
    skipAgentDiscovery: true,
    allowBundledStaticCatalogFallback: true,
    preferBundledStaticCatalogTransport: true,
  });
  if (!resolution.model) {
    throw new IsolatedCompletionError(
      "runtime-unavailable",
      resolution.error ?? `Unknown isolated completion model ${provider}/${request.model}.`,
    );
  }
  const runtimeModel = resolution.model;
  assertCurrent();
  const authProfileStore = await ensureAuthProfileStoreAsync(agentDir, {
    profileId: request.authProfileId,
    readOnly: true,
    allowKeychainPrompt: false,
    config,
  });
  const catalog = readAdmittedPublishedModelCatalog(snapshot) ?? snapshot.modelCatalog;
  const variants =
    catalog &&
    createModelCatalogSnapshotView(config, catalog).variantsOf({
      provider: runtimeModel.provider,
      id: runtimeModel.id,
    });
  const authParams = {
    provider: runtimeModel.provider,
    modelId: runtimeModel.id,
    ...(variants
      ? { observedRoutes: listModelCatalogObservedRoutes(variants) }
      : { modelApi: runtimeModel.api, modelBaseUrl: runtimeModel.baseUrl }),
    ...context,
    env: process.env,
    authProfileStore,
    sessionAuthProfileId: request.authProfileId,
    sessionAuthProfileSource: request.authProfileId ? "user" : undefined,
    requiredAuthProfileId: request.requiredAuthProfileId,
    ...(request.authProfileId ? { allowAuthProfileFallback: false } : {}),
    harnessId: harness.id,
    harnessRuntime: harness.id,
    harnessAuthBootstrap: harness.authBootstrap,
  } satisfies Parameters<typeof prepareAgentRuntimeAuth>[0];
  await reconcileAuthProfileQuotaBlocks(authParams);
  assertCurrent();
  const authAttempts = prepareAgentRuntimeAuth(authParams).attempts;
  return { model: runtimeModel, store: authProfileStore, attempts: authAttempts };
}
