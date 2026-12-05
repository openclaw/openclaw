import { selectApplicableRuntimeConfig } from "../config/config.js";
import { isEmbeddedMode } from "../infra/embedded-mode.js";
import { createPluginToolConstructionCap } from "../plugins/tool-grant-allowlist.js";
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
import { resolveOptionalMediaToolFactoryPlan } from "./openclaw-tools.media-factory-plan.js";
import type { ListedFactoryOptions } from "./openclaw-tools.plugin-context.js";
import { prepareProgressCardToolForOpenClawTools } from "./openclaw-tools.registration.js";
import { getPreparedModelRuntimeAuthStore } from "./prepared-model-runtime-auth.js";
import type { PreparedToolConstruction } from "./tool-construction-preparation.js";
import { normalizeToolPolicyName } from "./tool-policy.js";
import { hasGenerationToolAvailabilityAsync } from "./tools/media-tool-shared.js";
import { createOpenClawDelegateToolsForRunAsync } from "./tools/openclaw-delegate-tool.js";
import { resolveWorkspaceRoot } from "./workspace-dir.js";

export async function prepareOpenClawTools(
  options: ListedFactoryOptions,
  shared: PreparedToolConstruction,
  plan?: { witnessCoreToolNames?: ReadonlySet<string> },
) {
  const captured: ListedFactoryOptions = { ...options, config: shared.config };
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
  const rawConstructionCap = captured.pluginToolConstructionCap
    ? createPluginToolConstructionCap(captured.pluginToolConstructionCap)
    : undefined;
  const constructionCap = rawConstructionCap?.isNarrowing ? rawConstructionCap : undefined;
  const needsCoreTool = (toolName: string) =>
    !constructionCap ||
    (!captured.disableCoreTools &&
      (constructionCap.allowsCoreTool(toolName) ||
        constructionCap.isCoreCompanionTool(toolName))) ||
    plan?.witnessCoreToolNames?.has(normalizeToolPolicyName(toolName)) === true;
  const delegated =
    isEmbeddedMode() || !needsCoreTool("openclaw")
      ? []
      : await createOpenClawDelegateToolsForRunAsync({ ...captured, sessionAgentId }, shared);
  shared.assertCurrent();
  captured.assertInvocationCurrent?.();
  const webSearchConfigured =
    captured.webSearchEnabled === false || captured.config?.tools?.web?.search?.enabled === false
      ? undefined
      : !captured.onWebSearchConfiguration && !needsCoreTool("web_search")
        ? false
        : await prepareWebSearchConfiguration({
            config: captured.config,
            agentDir: captured.agentDir ?? resolveAgentDir(captured.config ?? {}, sessionAgentId),
            authStore: captured.authProfileStore,
            runtimeWebSearch: getActiveRuntimeWebToolsMetadataFromState()?.search,
          });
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
  const needsImageGenerate = needsCoreTool("image_generate");
  const needsVideoGenerate = needsCoreTool("video_generate");
  const needsMusicGenerate = needsCoreTool("music_generate");
  const needsPdf = needsCoreTool("pdf");
  const mediaPlan =
    needsImageGenerate || needsVideoGenerate || needsMusicGenerate || needsPdf
      ? resolveOptionalMediaToolFactoryPlan({
          config: availabilityConfig,
          workspaceDir,
          authStore: captured.authProfileStore,
          toolAllowlist: captured.pluginToolAllowlist,
          toolDenylist: captured.pluginToolDenylist,
          preparedModelRuntime: captured.preparedModelRuntime,
        })
      : { imageGenerate: false, videoGenerate: false, musicGenerate: false, pdf: false };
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
    needsImageGenerate
      ? prepareMediaAvailability("imageGenerate", "imageGenerationProviders", "image")
      : Promise.resolve(false),
    needsVideoGenerate
      ? prepareMediaAvailability("videoGenerate", "videoGenerationProviders", "video")
      : Promise.resolve(false),
    needsMusicGenerate
      ? prepareMediaAvailability("musicGenerate", "musicGenerationProviders", "music")
      : Promise.resolve(false),
    needsCoreTool("progress_card")
      ? prepareProgressCardToolForOpenClawTools({ ...captured, agentId: sessionAgentId })
      : Promise.resolve(false),
  ]);
  let personalInstructionsEnabled = false;
  if (!isEmbeddedMode() && needsCoreTool("personal_instructions")) {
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
    webSearchConfigured,
    personalInstructionsEnabled,
    mediaTools: { ...mediaPlan, imageGenerate, videoGenerate, musicGenerate },
    progressCardAvailable,
  };
}
