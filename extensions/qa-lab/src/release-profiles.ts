// Shared by QA orchestration and hash-verified, pre-install release admission.
// Keep this module dependency-free. Runner configuration belongs to scenarios, not profiles.
export type DockerE2eReleaseProfile = "beta" | "stable" | "full";
export type DockerE2eReleaseProfileInput = "minimum" | DockerE2eReleaseProfile;
export function normalizeReleaseProfile(raw: string | null | undefined): DockerE2eReleaseProfile {
  const profile = (raw ?? "stable").trim() || "stable";
  if (profile === "minimum") {
    return "beta";
  }
  if (profile === "beta" || profile === "stable" || profile === "full") {
    return profile;
  }
  throw new Error(
    `release profile must be one of: beta, stable, full. Got: ${JSON.stringify(raw)}`,
  );
}

export const BUNDLED_PLUGIN_INSTALL_UNINSTALL_SHARDS = 24;
const packageUpgradeLanes = [
  "doctor-switch",
  "update-channel-switch",
  "skill-install",
  "update-corrupt-plugin",
  "upgrade-survivor",
  "update-first-hop-compat",
  "published-upgrade-survivor",
  "root-managed-vps-upgrade",
  "update-restart-auth",
];
export const qaPackageProfiles = {
  release: ["release-typed-onboarding", ...packageUpgradeLanes, "plugins-offline", "plugin-update"],
  qualified: [
    "npm-onboard-channel-agent",
    "published-upgrade-survivor",
    "plugins-offline",
    "plugin-update",
  ],
  smoke: ["npm-onboard-channel-agent", "gateway-network", "config-reload"],
  package: [
    "npm-onboard-channel-agent",
    ...packageUpgradeLanes,
    "plugins-offline",
    "plugin-update",
  ],
  product: [
    "npm-onboard-channel-agent",
    ...packageUpgradeLanes,
    "plugins",
    "plugin-update",
    "mcp-channels",
    "cron-mcp-cleanup",
    "openai-web-search-minimal",
    "openwebui",
  ],
  plugin: [
    "npm-onboard-channel-agent",
    "npm-onboard-discord-candidate-channel-agent",
    "npm-onboard-slack-candidate-channel-agent",
    "doctor-switch",
    "update-channel-switch",
    "plugins-offline",
    "plugins",
    "kitchen-sink-plugin",
    "kitchen-sink-rpc",
    "plugin-update",
    "config-reload",
    "gateway-network",
    "mcp-channels",
    "cron-mcp-cleanup",
    ...Array.from(
      { length: BUNDLED_PLUGIN_INSTALL_UNINSTALL_SHARDS },
      (_, index) => `bundled-plugin-install-uninstall-${index}`,
    ),
  ],
} satisfies Record<string, readonly string[]>;

const commonSuites = [
  "live-cache",
  "live-gateway-docker",
  "live-models-openai-docker",
  "native-live-extensions-openai",
  "native-live-src-gateway-core",
  "native-live-src-gateway-profiles-openai",
  "openshell-e2e",
  "repo-e2e-agent-plugin-gateway",
  "repo-e2e-gateway-1",
  "repo-e2e-gateway-2",
  "repo-e2e-gateway-3",
  "repo-e2e-gateway-4",
  "repo-e2e-ui-1",
  "repo-e2e-ui-2",
  "repo-e2e-ui-3",
  "repo-e2e-ui-4",
];
const extended = [
  ...commonSuites,
  "live-acp-bind-docker",
  "live-cli-backend-docker",
  "live-cli-cache-docker",
  "live-codex-harness-docker",
  "live-codex-harness-gpt56-luna-docker",
  "live-codex-harness-gpt56-sol-docker",
  "live-codex-harness-gpt56-terra-docker",
  "live-gateway-google-docker",
  "live-models-anthropic-docker",
  "live-models-google-docker",
  "live-models-minimax-docker",
  "live-subagent-announce-docker",
  "native-live-src-agents",
  "native-live-src-agents-zai-coding",
  "native-live-src-gateway-backends",
  "native-live-src-gateway-profiles-google",
  "native-live-src-gateway-profiles-minimax",
  "native-live-src-gateway-profiles-openai-api-default",
  "native-live-src-gateway-profiles-openai-gpt56-ultra",
  "native-live-src-infra",
  "native-live-test",
];
const packageChecks = [
  "package-update-openai",
  "package-update-onboarding",
  "package-update-migrations",
  "package-update-self-upgrade",
];
const candidateChecks = [
  ...packageChecks,
  "core",
  "plugins-runtime-plugins",
  "plugins-runtime-services",
  ...Array.from("abcdefgh", (suffix) => `plugins-runtime-install-${suffix}`),
  "openwebui",
];

// The taxonomy partition runs with its own channel driver. Candidate and live
// partitions must not be executed a second time by the taxonomy shard runner.
const uiOverflow = { parent: "repo-e2e-agent-plugin-gateway", scenario: "repo-e2e-ui-overflow" };
const shared = { uiOverflow, packageLanes: qaPackageProfiles.release };
export const qaReleaseProfiles = {
  beta: { ...shared, taxonomy: "beta", suites: commonSuites, docker: packageChecks, soak: false },
  stable: {
    ...shared,
    taxonomy: "stable",
    suites: [
      ...extended,
      "live-gateway-anthropic-docker",
      "native-live-src-gateway-profiles-anthropic-smoke",
      "native-live-src-gateway-profiles-opencode-go-smoke",
    ],
    docker: candidateChecks,
    soak: true,
  },
  full: {
    ...shared,
    taxonomy: "",
    suites: [
      ...extended,
      "live-gateway-advisory-docker-deepseek-fireworks",
      "live-gateway-advisory-docker-opencode-openrouter",
      "live-gateway-advisory-docker-xai-zai",
      "live-gateway-anthropic-docker-full",
      "live-gateway-minimax-docker",
      "live-models-fireworks-docker",
      "live-models-moonshot-docker",
      "live-models-opencode-go-docker",
      "live-models-openrouter-docker",
      "live-models-xai-docker",
      "live-models-zai-docker",
      "native-live-extensions-a-k",
      "native-live-extensions-l-n",
      "native-live-extensions-media-audio",
      "native-live-extensions-media-music-google",
      "native-live-extensions-media-music-minimax",
      "native-live-extensions-media-video-a",
      "native-live-extensions-media-video-b",
      "native-live-extensions-media-video-c",
      "native-live-extensions-media-video-d",
      "native-live-extensions-moonshot",
      "native-live-extensions-o-z-other",
      "native-live-extensions-xai",
      "native-live-src-gateway-profiles-anthropic-opus",
      "native-live-src-gateway-profiles-anthropic-sonnet-haiku",
      "native-live-src-gateway-profiles-deepseek",
      "native-live-src-gateway-profiles-fireworks",
      "native-live-src-gateway-profiles-opencode-go-deepseek-glm",
      "native-live-src-gateway-profiles-opencode-go-kimi",
      "native-live-src-gateway-profiles-opencode-go-mimo",
      "native-live-src-gateway-profiles-opencode-go-minimax-qwen",
      "native-live-src-gateway-profiles-openrouter",
      "native-live-src-gateway-profiles-xai",
      "native-live-src-gateway-profiles-zai",
    ],
    docker: candidateChecks,
    soak: true,
  },
} as const;

export function qaReleaseProfile(raw: string | null | undefined) {
  return qaReleaseProfiles[normalizeReleaseProfile(raw)];
}

export function qaDockerChunkProfiles(label: string) {
  return ["beta", "minimum", "stable", "full"]
    .filter((id) => qaReleaseProfile(id).docker.includes(label))
    .join(" ");
}

export function qaTaxonomyReleasePartition(profileId: string) {
  return Object.values(qaReleaseProfiles).find(
    (profile) => profile.taxonomy && profile.taxonomy === profileId,
  );
}

// Selection is independent of the machines that run each partition. Explicit
// reruns select just their partition; they never attest the whole profile.
export function planQaReleaseCoverage(options: {
  releaseProfile: string;
  rerunGroup: string;
  runReleaseSoak: boolean;
  qaFilterSeen: boolean;
}) {
  const profile = qaReleaseProfile(options.releaseProfile);
  const soak = profile.soak || options.runReleaseSoak;
  const group = options.rerunGroup;
  const groups: string[] = [];
  if (group === "all") {
    groups.push("qa-parity");
    if (soak) {
      groups.push("qa-suites", "qa-docker");
    }
    if (soak || options.qaFilterSeen) {
      groups.push("qa-live");
    }
  } else if (group === "qa") {
    groups.push("qa-parity", "qa-live");
  } else if (["qa-suites", "qa-docker", "qa-parity", "qa-live"].includes(group)) {
    groups.push(group);
  }
  return {
    groups,
    soak,
    taxonomy: group === "all" || group === "qa" ? profile.taxonomy : "",
    packageLanes:
      group === "qualified-package" ? qaPackageProfiles.qualified : profile.packageLanes,
  };
}
