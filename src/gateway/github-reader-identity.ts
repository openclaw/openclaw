import { resolveConfiguredGitHubHost } from "../agents/github-host.js";
import { readNativeGitHubConfiguration } from "../agents/github-read-identity.js";
import {
  GitHubIdentityError,
  prepareGitHubReadIdentity,
  resolveConfiguredGitHubToolIdentity,
} from "../agents/github-tool-identity.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../secrets/runtime-state.js";
import { requestCurrentGitHubOAuthRefresh } from "./github-oauth-lifecycle.js";
import type { ControlUiGitHubPreviewIdentity } from "./github-public-api.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

export async function prepareGitHubReaderIdentity(
  context: GatewayRequestContext,
  agentId: string,
  assertActive: () => void,
) {
  const config = context.getRuntimeConfig();
  const configuredIdentity = () => {
    const current = context.getRuntimeConfig();
    if (resolveConfiguredGitHubHost(current) !== "github.com") {
      return undefined;
    }
    return (
      resolveConfiguredGitHubToolIdentity({ config: current, agentId, scope: "agent" }) ??
      resolveConfiguredGitHubToolIdentity({ config: current, agentId, scope: "system" })
    );
  };
  const managed = configuredIdentity() !== undefined;
  const native =
    !managed &&
    resolveConfiguredGitHubHost(config) === "github.com" &&
    config.gateway?.controlUi?.github?.token === undefined &&
    !process.env.GH_TOKEN?.trim() &&
    !process.env.GITHUB_TOKEN?.trim() &&
    readNativeGitHubConfiguration("github.com") === "configured";
  assertActive();
  let identity: ControlUiGitHubPreviewIdentity | undefined;
  let oauthCheckMs = 0;
  if (managed || native) {
    try {
      const prepared = await prepareGitHubReadIdentity({
        config,
        sourceConfig: getActiveSecretsRuntimeConfigSnapshot()?.sourceConfig ?? config,
        agentId,
        allowStale: true,
        getCurrentConfig: () => context.getRuntimeConfig(),
        assertActive,
        refresh: async () => {
          const startedAt = performance.now();
          try {
            await requestCurrentGitHubOAuthRefresh(agentId);
          } finally {
            oauthCheckMs += performance.now() - startedAt;
          }
        },
      });
      identity = managed ? prepared : { ...prepared, optionalAuth: true };
    } catch (error) {
      if (managed || !(error instanceof GitHubIdentityError)) {
        throw error;
      }
    }
  }
  return {
    identity,
    oauthCheckMs: Math.round(oauthCheckMs),
    assertSelected:
      identity?.assertSelected ??
      (() => {
        assertActive();
        if (configuredIdentity()) {
          throw new GitHubIdentityError("changed");
        }
      }),
  };
}
