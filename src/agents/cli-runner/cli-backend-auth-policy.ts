export type BundledCliBackendAuthPolicy = {
  strictSelectedProfile: boolean;
  oauthRefreshOwner: "core" | "cli";
  nativeAuthProfileIds?: readonly string[];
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
} satisfies Record<string, BundledCliBackendAuthPolicy>;

export function resolveBundledCliBackendAuthPolicy(
  backendId: string,
): BundledCliBackendAuthPolicy | undefined {
  return BUNDLED_CLI_BACKEND_AUTH_POLICIES[
    backendId as keyof typeof BUNDLED_CLI_BACKEND_AUTH_POLICIES
  ];
}

export function resolveNativeLoginBackendId(profileId: string | undefined): string | undefined {
  return Object.keys(BUNDLED_CLI_BACKEND_AUTH_POLICIES).find((backendId) =>
    resolveBundledCliBackendAuthPolicy(backendId)?.nativeAuthProfileIds?.includes(profileId ?? ""),
  );
}
