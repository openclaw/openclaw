import { selectApplicableRuntimeConfig } from "../config/config.js";
import { isEmbeddedMode } from "../infra/embedded-mode.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../secrets/runtime-state.js";
import { getActiveRuntimeWebToolsMetadataFromState } from "../secrets/runtime-web-tools-state.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import {
  hasMultipleSessionSharingIdentities,
  isUserProfileCatalogReady,
  prepareUserProfileCatalog,
} from "../state/user-profile-list.js";
import { prepareWebSearchConfiguration } from "../web-search/runtime.js";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveSessionAgentIds,
} from "./agent-scope.js";
import { ensureAuthProfileStoreWithoutExternalProfilesAsync } from "./auth-profiles/store-runtime.js";
import { resolveCapturedOpenClawToolsFsPolicy } from "./openclaw-tools.fs-policy.js";
import {
  createBuiltInToolFactoryPolicyMatcher,
  resolveOptionalMediaToolFactoryPlan,
} from "./openclaw-tools.media-factory-plan.js";
import type { ListedFactoryOptions } from "./openclaw-tools.plugin-context.js";
import { prepareProgressCardToolForOpenClawTools } from "./openclaw-tools.registration.js";
import { getPreparedModelRuntimeAuthStore } from "./prepared-model-runtime-auth.js";
import type { PreparedToolConstruction } from "./tool-construction-preparation.js";
import { hasGenerationToolAvailabilityAsync } from "./tools/media-tool-shared.js";
import { createOpenClawDelegateToolsForRunAsync } from "./tools/openclaw-delegate-tool.js";
import { resolveWorkspaceRoot } from "./workspace-dir.js";

export async function prepareOpenClawTools(
  options: ListedFactoryOptions,
  shared: PreparedToolConstruction,
) {
  const captured: ListedFactoryOptions = { ...options, config: shared.config };
  captured.webSearchEnabled =
    captured.webSearchEnabled !== false &&
    createBuiltInToolFactoryPolicyMatcher({
      config: captured.config,
      toolAllowlist: captured.pluginToolAllowlist,
      toolDenylist: captured.pluginToolDenylist,
    })("web_search");
  const { sessionAgentId } = resolveSessionAgentIds({
    sessionKey: captured.runSessionKey ?? captured.agentSessionKey,
    config: captured.config,
    agentId: captured.requesterAgentIdOverride,
  });
  captured.authProfileStore ??= captured.preparedModelRuntime
    ? getPreparedModelRuntimeAuthStore(captured.preparedModelRuntime)
    : undefined;
  captured.authProfileStore ??= await ensureAuthProfileStoreWithoutExternalProfilesAsync(
    captured.agentDir ?? resolveAgentDir(captured.config ?? {}, sessionAgentId),
    { allowKeychainPrompt: false },
  );
  captured.fsPolicy = resolveCapturedOpenClawToolsFsPolicy(captured, sessionAgentId);
  const delegated = isEmbeddedMode()
    ? { tools: [] }
    : await createOpenClawDelegateToolsForRunAsync({ ...captured, sessionAgentId }, shared);
  shared.assertCurrent();
  captured.assertInvocationCurrent?.();
  const managedSearchConfigured =
    !captured.webSearchEnabled || captured.config?.tools?.web?.search?.enabled === false
      ? undefined
      : await prepareWebSearchConfiguration({
          config: captured.config,
          agentDir: captured.agentDir ?? resolveAgentDir(captured.config ?? {}, sessionAgentId),
          authStore: captured.authProfileStore,
          runtimeWebSearch: getActiveRuntimeWebToolsMetadataFromState()?.search,
        });
  if (managedSearchConfigured) {
    captured.nativeWebSearch = undefined;
  }
  shared.assertCurrent();
  captured.assertInvocationCurrent?.();
  const runtimeSnapshot = getActiveSecretsRuntimeConfigSnapshot();
  const availabilityConfig =
    selectApplicableRuntimeConfig({
      inputConfig: captured.config,
      runtimeConfig: runtimeSnapshot?.config,
      runtimeSourceConfig: runtimeSnapshot?.sourceConfig,
    }) ?? captured.config;
  const inferredWorkspaceDir =
    captured.workspaceDir || !captured.config
      ? undefined
      : resolveAgentWorkspaceDir(captured.config, sessionAgentId);
  const workspaceDir = resolveWorkspaceRoot(captured.workspaceDir ?? inferredWorkspaceDir);
  const mediaPlan = resolveOptionalMediaToolFactoryPlan({
    sandboxed: captured.sandboxed,
    sandboxRoot: captured.sandboxRoot,
    sandboxFsBridge: captured.sandboxFsBridge,
    config: availabilityConfig,
    workspaceDir,
    authStore: captured.authProfileStore,
    toolAllowlist: captured.pluginToolAllowlist,
    toolDenylist: captured.pluginToolDenylist,
    preparedModelRuntime: captured.preparedModelRuntime,
  });
  const prepareMediaAvailability = async (
    tool: "imageGenerate" | "videoGenerate" | "musicGenerate",
    providerKey:
      | "imageGenerationProviders"
      | "videoGenerationProviders"
      | "musicGenerationProviders",
    kind: "image" | "video" | "music",
  ) =>
    mediaPlan[tool] &&
    (await hasGenerationToolAvailabilityAsync({
      cfg: availabilityConfig,
      agentDir: captured.agentDir,
      workspaceDir,
      authStore: captured.authProfileStore,
      modelConfig: availabilityConfig?.agents?.defaults?.mediaModels?.[kind],
      providerKey,
      providers: captured.preparedModelRuntime?.mediaCapabilityProviders?.[providerKey],
    }));
  const [imageGenerate, videoGenerate, musicGenerate, progressCardAvailable] = await Promise.all([
    prepareMediaAvailability("imageGenerate", "imageGenerationProviders", "image"),
    prepareMediaAvailability("videoGenerate", "videoGenerationProviders", "video"),
    prepareMediaAvailability("musicGenerate", "musicGenerationProviders", "music"),
    prepareProgressCardToolForOpenClawTools({ ...captured, agentId: sessionAgentId }),
  ]);
  let personalInstructionsEnabled = false;
  if (!isEmbeddedMode()) {
    const profileOptions = { env: shared.env };
    const catalog = isUserProfileCatalogReady(resolveOpenClawStateSqlitePath(shared.env))
      ? undefined
      : await prepareUserProfileCatalog(profileOptions);
    try {
      personalInstructionsEnabled = hasMultipleSessionSharingIdentities(profileOptions);
    } finally {
      catalog?.release();
    }
  }
  return {
    captured,
    delegated,
    webSearchConfigured: managedSearchConfigured || Boolean(captured.nativeWebSearch),
    personalInstructionsEnabled,
    mediaTools: { ...mediaPlan, imageGenerate, videoGenerate, musicGenerate },
    progressCardAvailable,
  };
}
