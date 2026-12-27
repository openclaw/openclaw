export type BundledCliBackendAuthPolicy = {
  strictSelectedProfile: boolean;
  oauthRefreshOwner: "core" | "cli";
  nativeAuthProfileIds?: readonly string[];
  /** Allow this bundled backend to consume its canonical provider's configured API key. */
  providerConfigApiKey?: boolean;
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
    strictSelectedProfile: false,
    oauthRefreshOwner: "core",
    providerConfigApiKey: true,
  },
} satisfies Record<string, BundledCliBackendAuthPolicy>;

export function resolveBundledCliBackendAuthPolicy(
  backendId: string,
): BundledCliBackendAuthPolicy | undefined {
  return BUNDLED_CLI_BACKEND_AUTH_POLICIES[
    backendId as keyof typeof BUNDLED_CLI_BACKEND_AUTH_POLICIES
  ];
}
