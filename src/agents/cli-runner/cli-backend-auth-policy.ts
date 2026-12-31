export type BundledCliBackendAuthPolicy = {
  strictSelectedProfile: boolean;
  oauthRefreshOwner: "core" | "cli";
  nativeAuthProfileIds?: readonly string[];
  configuredKeyOwner?: { pluginId: string; provider: string };
};

const BUNDLED_CLI_BACKEND_AUTH_POLICIES = {
  "claude-cli": {
    strictSelectedProfile: true,
    oauthRefreshOwner: "core",
    nativeAuthProfileIds: ["anthropic:claude-cli"],
  },
  "google-gemini-cli": {
    strictSelectedProfile: false,
    oauthRefreshOwner: "cli",
  },
  "zai-claude-agent-sdk": {
    strictSelectedProfile: true,
    oauthRefreshOwner: "core",
    configuredKeyOwner: { pluginId: "zai", provider: "zai" },
  },
} satisfies Record<string, BundledCliBackendAuthPolicy>;

export function resolveBundledCliBackendAuthPolicy(
  backendId: string,
): BundledCliBackendAuthPolicy | undefined {
  return BUNDLED_CLI_BACKEND_AUTH_POLICIES[
    backendId as keyof typeof BUNDLED_CLI_BACKEND_AUTH_POLICIES
  ];
}
