type ConfiguredRuntimePluginInstallCandidate = {
  pluginId: string;
  label: string;
  npmSpec: string;
  trustedSourceLinkedOfficialInstall: true;
  versionBoundToOpenClaw?: boolean;
  minimumCompatibleVersion?: string;
};

export const CONFIGURED_RUNTIME_PLUGIN_INSTALL_CANDIDATES: readonly ConfiguredRuntimePluginInstallCandidate[] =
  [
    {
      pluginId: "acpx",
      label: "ACPX Runtime",
      npmSpec: "@openclaw/acpx",
      trustedSourceLinkedOfficialInstall: true,
    },
    {
      pluginId: "codex",
      label: "Codex",
      npmSpec: "@openclaw/codex",
      trustedSourceLinkedOfficialInstall: true,
      versionBoundToOpenClaw: true,
      minimumCompatibleVersion: "2026.11.5-beta.1",
    },
  ];

export const VERSION_BOUND_RUNTIME_PLUGIN_IDS: ReadonlySet<string> = new Set(
  CONFIGURED_RUNTIME_PLUGIN_INSTALL_CANDIDATES.filter(
    (candidate) => candidate.versionBoundToOpenClaw,
  ).map((candidate) => candidate.pluginId),
);

export const VERSION_BOUND_RUNTIME_PLUGIN_POLICY_IDS_BY_SURFACE = {
  allow: VERSION_BOUND_RUNTIME_PLUGIN_IDS,
  deny: VERSION_BOUND_RUNTIME_PLUGIN_IDS,
  entries: VERSION_BOUND_RUNTIME_PLUGIN_IDS,
} as const;

export function resolveConfiguredRuntimePluginInstallCandidate(
  runtimeId: string,
): ConfiguredRuntimePluginInstallCandidate | undefined {
  return CONFIGURED_RUNTIME_PLUGIN_INSTALL_CANDIDATES.find(
    (candidate) => candidate.pluginId === runtimeId,
  );
}
