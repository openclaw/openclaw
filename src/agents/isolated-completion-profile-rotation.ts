import { isDeepStrictEqual } from "node:util";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { AssistantMessage, Model } from "../llm/types.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { markAuthProfileFailure } from "./auth-profiles/usage.js";
import {
  buildAssistantFailoverSignal,
  classifyAssistantFailoverReason,
} from "./embedded-agent-helpers/assistant-message-failures.js";
import { resolveAuthProfileFailureReason } from "./embedded-agent-runner/run/auth-profile-failure-policy.js";
import type { IsolatedHarnessAuth } from "./isolated-completion-harness-auth.js";
import { ensureAuthProfileStoreAsync } from "./model-auth.js";
import {
  createModelCatalogSnapshotView,
  listModelCatalogObservedRoutes,
} from "./model-catalog-view.js";
import { readAdmittedPublishedModelCatalog } from "./prepared-model-runtime.capture.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { prepareAgentRuntimeAuth } from "./runtime-plan/prepare-auth.js";

const log = createSubsystemLogger("agents/isolated-completion");

export async function prepareIsolatedProfileRotation(params: {
  harnessId: string;
  context: { config: OpenClawConfig; agentId: string; agentDir: string; workspaceDir: string };
  snapshot: PreparedModelRuntimeSnapshot;
}) {
  const { harnessId, context, snapshot } = params;
  const { config } = context;
  const agentDir = snapshot.agentDir;
  const loadStore = () =>
    ensureAuthProfileStoreAsync(agentDir, { readOnly: true, allowKeychainPrompt: false, config });
  let store: AuthProfileStore;
  try {
    store = await loadStore();
  } catch {
    return undefined;
  }

  const saveFailure = async (
    assistant: AssistantMessage,
    failure: Pick<Parameters<typeof markAuthProfileFailure>[0], "profileId" | "reason" | "modelId">,
  ) => {
    try {
      const sent = store.profiles[failure.profileId];
      if (
        sent?.type !== "oauth" &&
        !isDeepStrictEqual((await loadStore()).profiles[failure.profileId], sent)
      ) {
        return;
      }
      await markAuthProfileFailure({
        ...buildAssistantFailoverSignal(assistant),
        ...failure,
        store,
        cfg: config,
        agentDir,
      });
    } catch (error) {
      log.warn("Could not save an account's provider failure.", { error });
    }
  };

  const planAccounts = (model: Model): IsolatedHarnessAuth => {
    const catalog = readAdmittedPublishedModelCatalog(snapshot) ?? snapshot.modelCatalog;
    const variants =
      catalog &&
      createModelCatalogSnapshotView(config, catalog).variantsOf({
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
    return { model, store, attempts };
  };

  return {
    store,
    next(failure: {
      assistant?: AssistantMessage;
      profileId: string;
      model: Model;
    }): IsolatedHarnessAuth | undefined {
      const { assistant, profileId, model } = failure;
      if (assistant) {
        const failoverReason = classifyAssistantFailoverReason(assistant);
        if (!resolveAuthProfileFailureReason({ failoverReason, providerStarted: true })) {
          return undefined;
        }
        const reason = resolveAuthProfileFailureReason({ failoverReason });
        if (reason) {
          void trackAsyncWork(() =>
            saveFailure(assistant, { profileId, reason, modelId: model.id }),
          );
        }
      }
      try {
        const auth = planAccounts(model);
        return {
          ...auth,
          attempts: auth.attempts.filter(
            (attempt) => attempt.kind === "profile" && attempt.profileId !== profileId,
          ),
        };
      } catch (error) {
        log.warn("Could not look up other accounts after a provider failure.", { error });
        return undefined;
      }
    },
  };
}
