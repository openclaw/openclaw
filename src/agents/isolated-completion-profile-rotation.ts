import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AssistantMessage, Model } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { classifyAssistantFailoverReason } from "./embedded-agent-helpers/assistant-message-failures.js";
import { resolveAuthProfileFailureReason } from "./embedded-agent-runner/run/auth-profile-failure-policy.js";
import type { IsolatedHarnessAuth } from "./isolated-completion-harness-auth.js";
import {
  createModelCatalogSnapshotView,
  listModelCatalogObservedRoutes,
} from "./model-catalog-view.js";
import { readAdmittedPublishedModelCatalog } from "./prepared-model-runtime.capture.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { prepareAgentRuntimeAuth } from "./runtime-plan/prepare-auth.js";

const log = createSubsystemLogger("agents/isolated-completion");

export function canTryAnotherAccount(assistant: AssistantMessage): boolean {
  const failoverReason = classifyAssistantFailoverReason(assistant);
  return resolveAuthProfileFailureReason({ failoverReason, providerStarted: true }) !== null;
}

export function planOtherAccounts(params: {
  harnessId: string;
  context: { config: OpenClawConfig; agentId: string; agentDir: string; workspaceDir: string };
  snapshot: PreparedModelRuntimeSnapshot;
  store: AuthProfileStore;
  model: Model;
  profileId: string;
}): IsolatedHarnessAuth | undefined {
  const { harnessId, context, snapshot, store, model, profileId } = params;
  try {
    const catalog = readAdmittedPublishedModelCatalog(snapshot) ?? snapshot.modelCatalog;
    const variants =
      catalog &&
      createModelCatalogSnapshotView(context.config, catalog).variantsOf({
        provider: model.provider,
        id: model.id,
      });
    const { attempts } = prepareAgentRuntimeAuth({
      ...context,
      provider: model.provider,
      modelId: model.id,
      ...(variants
        ? { observedRoutes: listModelCatalogObservedRoutes(variants) }
        : { modelApi: model.api, modelBaseUrl: model.baseUrl }),
      env: process.env,
      authProfileStore: store,
      harnessId,
      harnessRuntime: harnessId,
    });
    return {
      model,
      store,
      attempts: attempts.filter(
        (attempt) => attempt.kind === "profile" && attempt.profileId !== profileId,
      ),
    };
  } catch (error) {
    log.warn("Could not look up other accounts after a usage limit.", { error });
    return undefined;
  }
}
