import { expect, it, type Mock } from "vitest";
import {
  inspectGitHubOAuthRecord,
  writeGitHubOAuthRecord,
  type GitHubIdentityScope,
  type GitHubOAuthRecord,
} from "../agents/github-oauth-records.js";
import { createSnapshot } from "../config/mutate.test-support.js";
import {
  hashRuntimeConfigValue,
  notifyRuntimeConfigWriteListeners,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GitHubToolIdentityConfig } from "../config/types.tools.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { getPluginRuntimeGenerationRegistry } from "../plugins/runtime/generation-state.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import type { createGatewaySchedulerClock } from "../test-utils/gateway-scheduler-clock.js";
import { expectCollected } from "../test-utils/retention.js";
import type { createGitHubOAuthLifecycle } from "./github-oauth-lifecycle.js";
import {
  ACCOUNT,
  NOW,
  oauthRecord,
  OLD_PROFILE,
  TOKENS,
} from "./github-oauth-lifecycle.test-support.js";
import type { GatewayClient } from "./server-methods/client-types.js";

// Caller callbacks must not share the sentinel registry's lexical context.
const isNotWebchatConnect = () => false;

type GitHubOAuthLifecycle = ReturnType<typeof createGitHubOAuthLifecycle>;

export function registerGitHubOAuthMaintenanceRetentionTests(params: {
  refreshFixture: (
    record?: Partial<GitHubOAuthRecord>,
    author?: boolean,
  ) => Promise<{ configured: GitHubToolIdentityConfig; lifecycle: GitHubOAuthLifecycle }>;
  createLifecycle: () => GitHubOAuthLifecycle;
  getContext: () => {
    currentConfig: OpenClawConfig;
    time: ReturnType<typeof createGatewaySchedulerClock>;
    refreshedTokens: string[];
  };
  selectedIdentity: (scope: GitHubIdentityScope) => GitHubToolIdentityConfig | undefined;
  expectStoredOAuth: (profileId: string, record: Record<string, unknown>) => Promise<void>;
  mocks: {
    refreshToken: Mock;
    refreshProfile: Mock;
  };
}) {
  const {
    refreshFixture,
    createLifecycle,
    getContext,
    selectedIdentity,
    expectStoredOAuth,
    mocks,
  } = params;

  it("releases the caller registry while OAuth maintenance remains scheduled", async () => {
    const { configured, lifecycle } = await refreshFixture(
      { accessExpiresAtMs: NOW + 3_600_000 },
      false,
    );
    const { currentConfig, time, refreshedTokens } = getContext();
    lifecycle.start();
    await time.wake();
    await writeGitHubOAuthRecord(oauthRecord(OLD_PROFILE, { accessExpiresAtMs: NOW - 1 }));
    expect(time.armedAtMs).toBeGreaterThan(NOW);

    const request = new AbortController();
    const client: GatewayClient = {
      connect: {
        minProtocol: 1,
        maxProtocol: 1,
        client: { id: "gateway-client", version: "test", platform: "test", mode: "backend" },
        role: "operator",
        scopes: ["operator.admin"],
      },
    };
    let currentClientAuthority = true;
    const hasCurrentClientAuthority = () => currentClientAuthority;
    const readRequestAuthority = () => ({
      scopes: ["operator.admin"],
      assertCurrent: () => {},
      revalidate: async () => {},
    });
    const fingerprint = hashRuntimeConfigValue(currentConfig);
    const snapshot = createSnapshot({ sourceConfig: currentConfig, hash: fingerprint });
    function publishConfigChange() {
      const registry = createEmptyPluginRegistry();
      const reference = new WeakRef(registry);
      withPluginRuntimeGatewayRequestScope(
        {
          client,
          hasCurrentClientAuthority,
          isWebchatConnect: isNotWebchatConnect,
          readRequestAuthority,
          signal: request.signal,
        },
        () =>
          withPluginRuntimeGenerationScope(
            { pluginRegistry: registry, metadataSnapshot: createPluginMetadataSnapshotFixture() },
            () =>
              notifyRuntimeConfigWriteListeners({
                configPath: snapshot.path,
                snapshot,
                sourceConfig: currentConfig,
                runtimeConfig: currentConfig,
                persistedHash: fingerprint,
                revision: 1,
                fingerprint,
                sourceFingerprint: fingerprint,
              }),
          ),
      );
      return reference;
    }
    const registryRef = publishConfigChange();
    request.abort();
    expect(time.armedAtMs).toBe(NOW);
    expect(mocks.refreshToken).not.toHaveBeenCalled();
    await expectCollected(registryRef);

    let refreshScope: ReturnType<typeof getPluginRuntimeGatewayRequestScope>;
    let refreshGeneration: ReturnType<typeof getPluginRuntimeGenerationRegistry>;
    mocks.refreshProfile.mockImplementation(async ({ token, assertCurrent }) => {
      await Promise.resolve();
      refreshScope = getPluginRuntimeGatewayRequestScope();
      refreshGeneration = getPluginRuntimeGenerationRegistry();
      assertCurrent?.();
      refreshedTokens.push(token);
      return ACCOUNT;
    });
    await time.wake();
    expect(mocks.refreshToken).toHaveBeenCalledOnce();
    expect(mocks.refreshProfile).toHaveBeenCalledOnce();
    expect(refreshScope?.client).toBe(client);
    expect(refreshScope?.isWebchatConnect).toBe(isNotWebchatConnect);
    expect(refreshScope?.hasCurrentClientAuthority).toBe(hasCurrentClientAuthority);
    expect(refreshScope?.readRequestAuthority).toBe(readRequestAuthority);
    expect(refreshScope?.signal).toBe(request.signal);
    expect(refreshScope?.pluginRegistry).toBeUndefined();
    expect(refreshScope?.declaredProviderOwners).toBeUndefined();
    expect(refreshGeneration).toBeUndefined();
    currentClientAuthority = false;
    expect(refreshScope?.hasCurrentClientAuthority?.()).toBe(false);
    expect(refreshedTokens).toEqual([TOKENS.accessToken]);
    expect(selectedIdentity("system")).toEqual(configured);
    await expectStoredOAuth(OLD_PROFILE, { refreshToken: TOKENS.refreshToken });
    expect(await inspectGitHubOAuthRecord(OLD_PROFILE)).toEqual({
      state: "valid",
      record: expect.not.objectContaining({ pendingRefresh: expect.anything() }),
    });
    await lifecycle.stop();
    expect(time.armedAtMs).toBeNull();
  });

  it("refreshes overdue tokens after sleep and rebuilds their deadline after restart", async () => {
    const { lifecycle } = await refreshFixture({ accessExpiresAtMs: NOW + 3_600_000 }, false);
    const { time } = getContext();
    lifecycle.start();
    await time.wake();
    expect(mocks.refreshToken).not.toHaveBeenCalled();
    time.setTime(NOW + 3_600_000);
    await time.wake();
    expect(mocks.refreshToken).toHaveBeenCalledOnce();
    await lifecycle.stop();
    closeOpenClawStateDatabaseForTest();
    time.setTime(NOW + 10 * 3_600_000);
    const restarted = createLifecycle();
    restarted.start();
    await time.wake();
    expect(mocks.refreshToken).toHaveBeenCalledTimes(2);
  });
}
