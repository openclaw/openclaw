import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  FILE_LOCK_TIMEOUT_ERROR_CODE,
  resetFileLockStateForTest,
} from "../../plugin-sdk/file-lock.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import { captureEnv, deleteTestEnvValue, setTestEnvValue } from "../../test-utils/env.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import {
  createOAuthRefreshCredential as oauth,
  oidcIdentity,
} from "./credential-fixtures.test-support.js";
import { isSettledOAuthRefreshFailure, OAuthRefreshFailureError } from "./oauth-refresh-failure.js";
import { buildRefreshContentionError } from "./oauth-refresh-lock-errors.js";
import { resolveApiKeyForProfile as resolveProfile } from "./oauth.js";
import { loadPersistedAuthProfileStore } from "./persisted.js";
import * as profiles from "./profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./runtime-snapshots.js";
import { ensureAuthProfileStore, saveAuthProfileStore } from "./store-runtime.js";
import type { AuthProfileStore, OAuthCredential } from "./types.js";
import { maybeReprobeWhamBlockedProfiles } from "./usage.js";
const { getOAuthApiKeyMock, refreshCredentialMock } = vi.hoisted(() => {
  vi.resetModules();
  return {
    getOAuthApiKeyMock: vi.fn<() => Promise<never>>(),
    refreshCredentialMock:
      vi.fn<(credential: OAuthCredential) => Promise<OAuthCredential | undefined>>(),
  };
});

vi.mock("../../llm/oauth.js", () => ({
  getOAuthApiKey: getOAuthApiKeyMock,
  getOAuthProviders: () => [{ id: "anthropic" }, { id: "openai" }],
}));

vi.mock("../cli-credentials.js", () => ({
  readCodexCliCredentialsCached: () => null,
  readMiniMaxCliCredentialsCached: () => null,
}));

// mock-isolation: OAuth store fixtures do not discover installed provider hints.
vi.mock("./doctor.js", () => ({ formatAuthDoctorHint: async () => "" }));

// mock-isolation: OAuth fixtures control credentials without initializing installed provider runtimes.
vi.mock("../../plugins/provider-runtime.runtime.js", () => ({
  formatProviderAuthProfileApiKeyWithPlugin: async (params: { context?: { access?: string } }) =>
    params.context?.access,
  resolveProviderOAuthCredentialWithPlugin: async (params: { credential: OAuthCredential }) => {
    const credential = await refreshCredentialMock(params.credential);
    return credential
      ? { status: "available", credential, apiKey: credential.access }
      : { status: "unhandled" };
  },
  resolveProviderOAuthRefreshCapabilityWithPlugin: async () => ({ status: "unhandled" }),
}));

// mock-isolation: OAuth fallback fixtures control stored agents and refresh results without unrelated external credentials.
vi.mock("../../plugins/provider-external-auth-core.js", async () =>
  (await import("../../plugins/provider-external-auth.test-support.js")).createExternalAuthMock(),
);

vi.mock("../../plugins/provider-runtime.js", () => ({
  buildProviderMissingAuthMessageWithPlugin: () => undefined,
  resolveProviderDeprecatedAuthProfileIds: () => [],
  prepareProviderSyntheticAuthWithPlugin: async () => undefined,
  shouldDeferProviderSyntheticProfileAuthWithPlugin: () => false,
}));

afterAll(() => {
  vi.doUnmock("../../llm/oauth.js");
  vi.doUnmock("../cli-credentials.js");
  vi.doUnmock("../../plugins/provider-runtime.runtime.js");
  vi.doUnmock("./doctor.js");
  vi.doUnmock("../../plugins/provider-external-auth-core.js");
  vi.doUnmock("../../plugins/provider-runtime.js");
  vi.resetModules();
});

describe("resolveApiKeyForProfile fallback to main agent", () => {
  const envSnapshot = captureEnv(["OPENCLAW_STATE_DIR", "OPENCLAW_AGENT_DIR", "OPENAI_API_KEY"]);
  let tmpDir: string;
  let mainAgentDir: string;

  beforeEach(async () => {
    resetFileLockStateForTest();
    getOAuthApiKeyMock.mockReset().mockImplementation(async () => {
      throw new Error("invalid_grant");
    });
    refreshCredentialMock.mockReset().mockResolvedValue(undefined);
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oauth-fallback-test-"));
    mainAgentDir = path.join(tmpDir, "agents", "main", "agent");
    await fs.mkdir(mainAgentDir, { recursive: true });

    setTestEnvValue("OPENCLAW_STATE_DIR", tmpDir);
    setTestEnvValue("OPENCLAW_AGENT_DIR", mainAgentDir);
    deleteTestEnvValue("OPENAI_API_KEY");
    clearRuntimeAuthProfileStoreSnapshots();
    setRuntimeConfigSnapshot({});
  });

  function setup(
    overrides: Partial<OAuthCredential> = {},
    profileId = "openai:default",
    persist = true,
  ) {
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [profileId]: oauth({ expires: 1, ...overrides }) },
    };
    if (persist) {
      saveAuthProfileStore(store, mainAgentDir);
    }
    return { store, profileId, agentDir: mainAgentDir };
  }

  function readStore(): AuthProfileStore {
    return loadPersistedAuthProfileStore(mainAgentDir) ?? { version: 1, profiles: {} };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    clearRuntimeConfigSnapshot();
    resetFileLockStateForTest();
    clearRuntimeAuthProfileStoreSnapshots();
    await cleanupSessionStateForTest({ stateDir: tmpDir });
    closeOpenClawAgentDatabasesForTest();
    vi.unstubAllGlobals();

    envSnapshot.restore();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("retries a late WHAM 401 with the bearer renewed by another request", async () => {
    const expires = Date.now() + 3_600_000;
    const { store, profileId, agentDir } = setup(
      { accountId: "account", access: "A", expires },
      undefined,
      false,
    );
    store.usageStats = {
      [profileId]: {
        blockedReason: "subscription_limit",
        blockedSource: "wham",
        blockedUntil: expires,
      },
    };
    saveAuthProfileStore(store, agentDir);
    const renewed = oauth({
      accountId: "account",
      idToken: oidcIdentity({ "https://api.openai.com/auth": { chatgpt_user_id: "user" } }).idToken,
      access: "B",
      refresh: "renewed",
      expires: expires + 3_600_000,
    });
    const wham = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => {
        const current = readStore();
        current.profiles[profileId] = renewed;
        saveAuthProfileStore(current, agentDir);
        return new Response(null, { status: 401 });
      })
      .mockResolvedValueOnce(
        Response.json({
          account_id: "account",
          user_id: "user",
          rate_limit: { limit_reached: false },
        }),
      );

    await maybeReprobeWhamBlockedProfiles({ store, agentDir, profileIds: [profileId] });

    expect(refreshCredentialMock).not.toHaveBeenCalled();
    expect(getOAuthApiKeyMock).not.toHaveBeenCalled();
    expect(
      wham.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization")),
    ).toEqual(["Bearer A", "Bearer B"]);
    const saved = readStore();
    expect(saved.profiles[profileId]).toEqual(renewed);
    expect(saved.usageStats?.[profileId]?.blockedUntil).toBeUndefined();
  });

  it("persists a forced model-auth plugin refresh before returning", async () => {
    const { getApiKeyForModelCore } = await import("../model-auth.js");
    const params = setup({ expires: Date.now() + 86_400_000 });
    const rotated = oauth({
      access: "rotated-access",
      refresh: "rotated-refresh",
      expires: Date.now() + 86_400_000,
      accountId: "acct-rotated",
    });
    refreshCredentialMock.mockResolvedValueOnce(rotated);
    await expect(
      getApiKeyForModelCore({
        model: makeProviderModelFixture({
          id: "test-model",
          provider: "openai",
          api: "openai-chatgpt-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
        }),
        ...params,
        forceRefresh: true,
        lockedProfile: true,
      }),
    ).resolves.toMatchObject({ apiKey: rotated.access, profileId: params.profileId });
    expect(refreshCredentialMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining(params.store.profiles[params.profileId]!),
    );
    expect(readStore().profiles[params.profileId]).toEqual(rotated);
  });

  it("fails closed for unchanged expired credentials", async () => {
    const params = setup();
    refreshCredentialMock.mockImplementationOnce(async (credential) => credential);
    await expect(resolveProfile(params)).rejects.toThrow(OAuthRefreshFailureError);
    expect(refreshCredentialMock).toHaveBeenCalledOnce();
    expect(getOAuthApiKeyMock).not.toHaveBeenCalled();
    expect(readStore().profiles[params.profileId]).toMatchObject({
      access: expect.stringContaining(":failed:access:"),
      refresh: expect.stringContaining(":failed:refresh:"),
    });
  });

  it("rejects direct API-key routes before refreshing managed OAuth", async () => {
    const { profileId, ...auth } = setup({}, "openai:user@example.test");
    const { hasAvailableAuthForProvider: hasAuth, resolveApiKeyForProviderCore: resolve } =
      await import("../model-auth.js");
    const params = {
      provider: "openai",
      modelApi: "openai-responses",
      ...auth,
    };
    await expect(resolve(params)).rejects.toThrow('No API key found for provider "openai"');
    await expect(resolve({ ...params, profileId, lockedProfile: true })).rejects.toThrow(
      /requires an OpenAI API key profile/,
    );
    await expect(hasAuth(params)).resolves.toBe(false);
    expect(refreshCredentialMock).not.toHaveBeenCalled();
    expect(getOAuthApiKeyMock).not.toHaveBeenCalled();
  });

  it("surfaces frozen contention once without exposing the lock path", async () => {
    const params = setup();
    const lockPath = path.join(mainAgentDir, "oauth-refresh.lock");
    const refreshError = buildRefreshContentionError({
      provider: "openai",
      profileId: params.profileId,
      cause: Object.assign(new Error(`file lock timeout for ${lockPath}`), {
        code: FILE_LOCK_TIMEOUT_ERROR_CODE,
        lockPath,
      }),
    });
    refreshCredentialMock.mockRejectedValueOnce(Object.freeze(refreshError));
    const failure = await resolveProfile({ ...params, forceRefresh: true }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(OAuthRefreshFailureError);
    expect(isSettledOAuthRefreshFailure(failure)).toBe(true);
    expect(failure).toMatchObject({
      provider: "openai",
      profileId: params.profileId,
      reason: null,
      cause: { code: "refresh_contention", lockPath },
    });
    const message = formatErrorMessage(failure);
    expect(message.match(/OAuth token refresh failed/g)).toHaveLength(1);
    expect(message.match(/OAuth refresh failed \(refresh_contention\)/g)).toHaveLength(1);
    expect(message).not.toContain(lockPath);
    expect(message).not.toContain("file lock timeout");
  });

  it.each([
    [false, new Error("provider rejected: REFRESH_TOKEN_REUSED (401)")],
    [true, "provider rejected: Refresh_Token_Reused (401)"],
    [false, new Error("provider rejected: REFRESH TOKEN HAS ALREADY BEEN USED (401)")],
    [true, "provider rejected: Refresh Token Has Already Been Used (401)"],
    [false, new Error("provider rejected: ALREADY BEEN USED TO GENERATE A NEW ACCESS TOKEN (401)")],
    [true, "provider rejected: Already Been Used To Generate A New Access Token (401)"],
  ] as const)("clears stale lastGood; locked=%s, error=%s", async (locked, refreshError) => {
    const params = setup({}, undefined, false);
    const { store, profileId } = params;
    const alternateId = "openai:user@example.test";
    store.profiles[alternateId] = oauth({
      access: "healthy-access",
      refresh: "healthy-refresh",
      expires: Date.now() + 30 * 60 * 1000,
      email: "user@example.test",
    });
    store.lastGood = { openai: profileId };
    saveAuthProfileStore(store, mainAgentDir);
    getOAuthApiKeyMock.mockRejectedValueOnce(refreshError);
    const { resolveApiKeyForProviderCore } = await import("../model-auth.js");
    const resolution = resolveApiKeyForProviderCore({
      provider: "openai",
      modelApi: "openai-chatgpt-responses",
      ...params,
      lockedProfile: locked,
    });
    if (locked) {
      await expect(resolution).rejects.toThrow(OAuthRefreshFailureError);
      expect(readStore().lastGood).toBeUndefined();
    } else {
      const resolved = await resolution;
      expect(resolved).toMatchObject({
        apiKey: "healthy-access",
        profileId: alternateId,
        source: `profile:${alternateId}`,
        mode: "oauth",
      });
      expect(readStore().lastGood).toBeUndefined();
      await profiles.markAuthProfileSuccess({
        store: ensureAuthProfileStore(mainAgentDir),
        provider: "openai",
        profileId: alternateId,
        agentDir: mainAgentDir,
      });
      expect(readStore().lastGood?.openai).toBe(alternateId);
    }
    expect(getOAuthApiKeyMock).toHaveBeenCalledOnce();
  });

  it("preserves lastGood for unrelated refresh failures", async () => {
    const params = setup({}, undefined, false);
    const { store, profileId } = params;
    store.lastGood = { openai: profileId };
    saveAuthProfileStore(store, mainAgentDir);
    getOAuthApiKeyMock.mockRejectedValueOnce(new Error("invalid_grant"));
    await expect(resolveProfile(params)).rejects.toThrow("invalid_grant");
    expect(getOAuthApiKeyMock).toHaveBeenCalledOnce();
    expect(readStore().lastGood).toEqual({ openai: profileId });
  });

  it("preserves the refresh diagnosis when stale lastGood cleanup fails", async () => {
    const params = setup({}, undefined, false);
    const { store, profileId } = params;
    store.lastGood = { openai: profileId };
    saveAuthProfileStore(store, mainAgentDir);
    const cleanup = vi
      .spyOn(profiles, "clearLastGoodProfileWithLock")
      .mockRejectedValueOnce(new Error("synthetic last-good cleanup failure"));
    getOAuthApiKeyMock.mockRejectedValueOnce(new Error("refresh_token_reused"));
    const failure = await resolveProfile(params).catch((error: unknown) => error);
    expect(getOAuthApiKeyMock).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledExactlyOnceWith({
      provider: "openai",
      profileId,
      agentDir: undefined,
    });
    expect(failure).toBeInstanceOf(OAuthRefreshFailureError);
    expect(String(failure)).toContain("refresh_token_reused");
    expect(String(failure)).not.toContain("synthetic last-good cleanup failure");
  });
});
