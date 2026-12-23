export const PLUGIN_MANIFEST_CONTRACT_KEYS = [
  "codeModeExecutors",
  "agentToolResultMiddleware",
  "trustedToolPolicies",
  "externalAuthProviders",
  "decisionProviders",
  "embeddingProviders",
  "speechProviders",
  "realtimeTranscriptionProviders",
  "selectDictationOnInstall",
  "downloadDictationModelOnInstall",
  "realtimeVoiceProviders",
  "mediaUnderstandingProviders",
  "transcriptSourceProviders",
  "documentExtractors",
  "imageGenerationProviders",
  "videoGenerationProviders",
  "musicGenerationProviders",
  "webContentExtractors",
  "webFetchProviders",
  "webSearchProviders",
  "workerProviders",
  "workerProfileSuggestions",
  "storageProviders",
  "usageProviders",
  "migrationProviders",
  "gatewayMethodDispatch",
  "commandRuntimeCapabilities",
  "sessionScheduledTurns",
  "subagentProfiles",
  "repositoryIntegrations",
  "conversationAccess",
  "tools",
] as const;

const families = PLUGIN_MANIFEST_CONTRACT_KEYS.map((key) => ({
  key,
  slug: key.replace(/Providers$/u, "").replace(/[A-Z]/gu, (letter) => "-" + letter.toLowerCase()),
})).toSorted((left, right) => left.slug.localeCompare(right.slug, "en"));

export function isPluginCapabilityDefinition(key: unknown, slug: unknown): slug is string {
  return families.some((family) => family.key === key && family.slug === slug);
}

export function parsePluginCapabilities(value: string | null | undefined): string[] {
  const requested = new Set(value?.split(",").map((slug) => slug.trim()));
  return families.filter(({ slug }) => requested.has(slug)).map(({ slug }) => slug);
}

export function declaredPluginCapabilities(
  contracts: Record<string, readonly string[] | undefined> | undefined,
): string[] {
  return families
    .filter(({ key }) => contracts?.[key]?.some((value) => value.trim()))
    .map(({ slug }) => slug);
}
