import fs from "node:fs/promises";
import path from "node:path";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  loadAuthProfileStoreForSecretsRuntime as loadStore,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "openclaw/plugin-sdk/agent-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { upsertAuthProfile, upsertAuthProfileAsync } from "openclaw/plugin-sdk/provider-auth";
import { useSessionStoreTempDirs } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { afterAll, afterEach, describe, expect, it as baseIt, vi } from "vitest";
import {
  applyCodexAppServerAuthProfile as applyAuth,
  bridgeCodexAppServerStartOptions as bridgeStart,
  refreshCodexAppServerAuthTokens as refreshTokens,
  resolveCodexAppServerAuthAccountCacheKey as authCacheKey,
  resolveCodexAppServerHomeDir as codexHomeDir,
  resolveCodexAppServerPreparedAuthHandoff as prepareHandoff,
  resolveCodexAppServerPreparedAuthProfileSnapshot as prepareSnapshot,
} from "./auth-bridge.js";
import {
  type AccountRotation,
  type AuthProfileCredential,
  type AuthProfileStore,
  type OAuthProfile,
  type Rotation,
  authHandoff,
  oauthProfile,
  rotation,
  tokenResult,
} from "./auth-bridge.test-support.js";
import {
  resolveCodexAppServerFallbackApiKeyCacheKey,
  resolveCodexAppServerPreparedApiKeyCacheKey,
} from "./auth-cache-key.js";
import { codexPreparedInferenceAuthKind } from "./auth-types.js";
import {
  ensureCodexAppServerClientRuntime,
  recordCodexAppServerAuthHandoff,
} from "./client-runtime.js";
import { reconcileCodexComputerUseStartArtifacts as reconcileArtifacts } from "./computer-use-artifacts.js";
import type { CodexAppServerStartOptions } from "./config.js";
import type { resolveMacOSDesktopCodexAppPathCandidates } from "./desktop-app-paths.js";
import { createClientHarness, createCodexTestOAuthProfile } from "./test-support.js";
import { resolveCodexAppServerSpawnEnv } from "./transport-stdio.js";

const agentDirs = useSessionStoreTempDirs(afterAll, "openclaw-codex-");

function it(name: string, run: (context: { agentDir: string }) => Promise<void>) {
  baseIt(name, () => run({ agentDir: agentDirs.make() }));
}

const oauth = vi.hoisted(() => ({
  refresh: vi.fn(),
}));

it("keeps host OAuth secret from native Codex", async () => {
  const profileId = "openai:token-sharing:test";
  const credential = {
    type: "oauth" as const,
    provider: "openai",
    authFlow: "chatgpt-token-sharing",
    access: "synthetic-scoped-access",
    refresh: "synthetic-refresh",
    expires: Date.now() + 60_000,
    issuer: "https://auth.openai.com",
    clientId: "synthetic-client",
    idToken: `header.${Buffer.from(JSON.stringify({ sub: "synthetic-subject" })).toString("base64url")}.signature`,
  };
  const params = {
    authRequirement: "api-key" as const,
    authProfileId: profileId,
    resolvedApiKey: credential.access,
    authProfileStore: { version: 1, profiles: { [profileId]: credential } },
    homeScope: "agent" as const,
    subscriptionProfileRequiredError: "required",
    subscriptionProfileUnusableError: "unusable",
  };
  const handoff = await prepareHandoff(params);
  expect(handoff.authProfileId).toBe(profileId);
  expect(handoff.preparedAuth?.kind).toBe("profile");
  if (handoff.preparedAuth?.kind !== "profile") {
    throw new Error("expected profile handoff");
  }
  expect(codexPreparedInferenceAuthKind(handoff.preparedAuth)).toBe("host-oauth");
  expect(handoff.preparedAuth.snapshot).toMatchObject({
    inferenceAuth: "host-oauth",
    loginParams: { type: "apiKey" },
  });
  expect(JSON.stringify(handoff.preparedAuth.snapshot)).not.toContain(credential.access);
  expect(handoff.preparedAuth.snapshot).not.toHaveProperty("chatgptAccountId");
  const h = createClientHarness();
  try {
    const applying = applyAuth({
      client: h.client,
      preparedAuth: handoff.preparedAuth,
      authRequirement: "api-key",
      startOptions: {
        transport: "stdio",
        command: "codex",
        args: [],
        homeScope: "agent",
        headers: {},
      },
    });
    const login = JSON.parse(await h.waitForWrite(0));
    expect(login.method).toBe("account/login/start");
    expect(login.params).toEqual(handoff.preparedAuth.snapshot?.loginParams);
    expect(JSON.stringify(login)).not.toContain(credential.access);
    h.send({ id: login.id, result: { type: "apiKey" } });
    await applying;
  } finally {
    h.client.close();
  }
  await expect(prepareHandoff({ ...params, homeScope: "user" })).rejects.toThrow("isolated home");
  await expect(prepareHandoff({ ...params, requirePreparedAuth: true })).rejects.toThrow(
    "managed local",
  );
});

type MockDesktopCandidate = ReturnType<typeof resolveMacOSDesktopCodexAppPathCandidates>[number];
const desktop = vi.hoisted(() => ({
  cache: vi.fn<(_params: { forceRefresh?: boolean }) => Promise<boolean>>(async () => false),
  marketplace: vi.fn<(_params?: unknown) => Promise<string | undefined>>(async () => undefined),
  service: vi.fn<typeof import("./computer-use-service.js").ensureCodexComputerUseServiceApp>(
    async () => undefined,
  ),
  marketplaceSource: vi.fn<
    (params: {
      candidates?: readonly MockDesktopCandidate[];
    }) => Promise<MockDesktopCandidate | undefined>
  >(async (params) => params.candidates?.[0]),
  serviceSource: vi.fn<
    (params: { sourceAppCandidates?: readonly string[] }) => Promise<string | undefined>
  >(async (params) => params.sourceAppCandidates?.[0]),
}));

const providerMocks = vi.hoisted(() => ({
  format: vi.fn(),
  refresh: vi.fn(async (params: { provider?: string; context: { refresh: string } }) => {
    const refreshed = await oauth.refresh(params.context.refresh);
    return refreshed
      ? {
          ...params.context,
          ...refreshed,
          type: "oauth",
          provider: "openai",
        }
      : undefined;
  }),
}));

vi.mock("openclaw/plugin-sdk/agent-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/agent-runtime")>();
  const { saveAuthProfileStore } = actual;
  return {
    ...actual,
    resolveApiKeyForProfile: async (
      params: Parameters<typeof actual.resolveApiKeyForProfile>[0],
    ) => {
      const credential = params.store.profiles[params.profileId];
      if (!credential) {
        return null;
      }
      if (credential.type === "api_key") {
        const apiKey =
          credential.key?.trim() ||
          (credential.keyRef?.source === "env" ? process.env[credential.keyRef.id]?.trim() : "");
        return apiKey ? { apiKey, provider: credential.provider } : null;
      }
      if (credential.type === "token") {
        const apiKey =
          credential.token?.trim() ||
          (credential.tokenRef?.source === "env"
            ? process.env[credential.tokenRef.id]?.trim()
            : "");
        return apiKey ? { apiKey, provider: credential.provider, email: credential.email } : null;
      }
      if (credential.type !== "oauth") {
        return null;
      }
      let oauthCredential = credential;
      if (params.forceRefresh || (oauthCredential.expires ?? 0) <= Date.now()) {
        const refreshed = await providerMocks.refresh({
          provider: oauthCredential.provider,
          context: oauthCredential,
        });
        if (refreshed?.access) {
          const refreshedCredential = refreshed as typeof oauthCredential;
          params.validateOAuthCredential?.(refreshedCredential);
          oauthCredential = refreshedCredential;
          params.store.profiles[params.profileId] = oauthCredential;
          if (params.agentDir || process.env.OPENCLAW_STATE_DIR) {
            saveAuthProfileStore(params.store, params.agentDir);
          }
        }
      } else {
        params.validateOAuthCredential?.(oauthCredential);
      }
      const formatted = await providerMocks.format({
        provider: oauthCredential.provider,
        context: oauthCredential,
      });
      const apiKey =
        typeof formatted === "string" && formatted ? formatted : oauthCredential.access;
      if (!apiKey) {
        return null;
      }
      const result = { apiKey, provider: oauthCredential.provider, email: oauthCredential.email };
      Object.defineProperty(result, "credential", { value: oauthCredential });
      return result;
    },
    refreshOAuthCredentialForRuntime: async (
      params: Parameters<typeof actual.refreshOAuthCredentialForRuntime>[0],
    ) => {
      const refreshed = await providerMocks.refresh({
        provider: params.credential.provider,
        context: params.credential,
      });
      return refreshed
        ? {
            ...params.credential,
            ...refreshed,
            type: "oauth" as const,
          }
        : null;
    },
  };
});

vi.mock("./computer-use-service.js", () => ({
  ensureCodexComputerUseServiceApp: desktop.service,
  resolveCodexComputerUseServiceAppSourcePath: desktop.serviceSource,
}));

vi.mock("./computer-use-marketplace.js", () => ({
  ensureCodexManagedBundledMarketplace: desktop.marketplace,
  resolveCodexManagedBundledMarketplaceSource: desktop.marketplaceSource,
}));

vi.mock("./computer-use-cache.js", () => ({
  ensureCodexComputerUseSharedPluginCache: desktop.cache,
}));

vi.mock("./desktop-app-paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./desktop-app-paths.js")>();
  return {
    ...actual,
    resolveMacOSDesktopCodexAppPathCandidates: (platform?: NodeJS.Platform) =>
      actual.resolveMacOSDesktopCodexAppPathCandidates(platform ?? "darwin"),
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  clearRuntimeAuthProfileStoreSnapshots();
  oauth.refresh.mockReset();
  providerMocks.format.mockReset();
  providerMocks.refresh.mockClear();
  desktop.service.mockClear();
  desktop.marketplace.mockClear();
  desktop.cache.mockReset();
  desktop.cache.mockResolvedValue(false);
  desktop.marketplaceSource.mockReset();
  desktop.marketplaceSource.mockImplementation(async (params) => params.candidates?.[0]);
  desktop.serviceSource.mockReset();
  desktop.serviceSource.mockImplementation(
    async (params: { sourceAppCandidates?: readonly string[] }) => params.sourceAppCandidates?.[0],
  );
});

function createStartOptions(
  overrides: Partial<CodexAppServerStartOptions> = {},
): CodexAppServerStartOptions {
  return {
    transport: "stdio",
    command: "codex",
    commandSource: "resolved-managed",
    args: ["app-server"],
    headers: { authorization: "Bearer dev-token" },
    ...overrides,
  };
}

const MANAGED_AUTH_ARGS = [
  "-c",
  'cli_auth_credentials_store="ephemeral"',
  "-c",
  "thread_unload_delay_secs=0",
  "app-server",
];

async function expectPathMissing(filePath: string): Promise<void> {
  try {
    await fs.access(filePath);
  } catch (error) {
    expect((error as NodeJS.ErrnoException).code).toBe("ENOENT");
    return;
  }
  throw new Error(`Expected missing path: ${filePath}`);
}

function profileStore<T extends AuthProfileCredential>(credential: T) {
  return { version: 1, profiles: { "openai:work": credential } };
}

function profile(agentDir: string, authProfileStore?: AuthProfileStore) {
  return { agentDir, authProfileId: "openai:work", authProfileStore };
}

function expectProfiles(
  expected: Partial<OAuthProfile>,
  ...profiles: (AuthProfileCredential | undefined)[]
) {
  for (const credential of profiles) {
    expect(credential).toMatchObject(expected);
  }
}
function sendRefresh(harness: ReturnType<typeof createClientHarness>, id: string) {
  harness.send({
    id,
    method: "account/chatgptAuthTokens/refresh",
    params: { reason: "unauthorized", previousAccountId: "account-a" },
  });
}

function readProfile(agentDir?: string) {
  return loadStore(agentDir).profiles["openai:work"];
}

function persistProfile(agentDir: string, credential: AuthProfileCredential): void {
  upsertAuthProfile({ agentDir, profileId: "openai:work", credential });
}

function authFixture(agentDir: string, credential: AuthProfileCredential, persisted = false) {
  if (persisted) {
    persistProfile(agentDir, credential);
  }
  const store: AuthProfileStore = persisted ? loadStore(agentDir) : profileStore(credential);
  const params = profile(agentDir, store);
  const request = vi.fn(async () => ({ type: "chatgptAuthTokens" }));
  return {
    store,
    params,
    request,
    save: (next: AuthProfileCredential) => persistProfile(agentDir, next),
    read: () => readProfile(agentDir),
    apply: (extra: Partial<Parameters<typeof applyAuth>[0]> = {}) =>
      applyAuth({ client: { request } as never, ...params, ...extra }),
    refresh: (extra: Partial<Parameters<typeof refreshTokens>[0]> = {}) =>
      refreshTokens({ ...params, ...extra }),
  };
}

function expectApiKeyLogin(
  request: ReturnType<typeof vi.fn>,
  apiKey: string,
  readAccount = false,
): void {
  const options = expect.anything();
  const login = ["account/login/start", { type: "apiKey", apiKey }, options];
  if (readAccount) {
    expect(request).toHaveBeenNthCalledWith(1, "account/read", { refreshToken: false }, options);
    expect(request).toHaveBeenNthCalledWith(2, ...login);
  } else {
    expect(request).toHaveBeenCalledWith(...login);
  }
}

function expectTokenLogin(
  request: ReturnType<typeof vi.fn>,
  accessToken: string,
  chatgptAccountId: string,
  chatgptPlanType: string | null = null,
  count?: number,
): void {
  const call = [
    "account/login/start",
    { type: "chatgptAuthTokens", accessToken, chatgptAccountId, chatgptPlanType },
    expect.anything(),
  ];
  if (count === undefined) {
    expect(request).toHaveBeenCalledWith(...call);
  } else {
    expect(request.mock.calls).toEqual(Array.from({ length: count }, () => call));
  }
}

function chatgptAccessToken(accountId: string, subject?: string): string {
  return [
    Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
    Buffer.from(
      JSON.stringify({
        "https://api.openai.com/auth": { chatgpt_account_id: accountId },
        ...(subject ? { sub: subject } : {}),
      }),
    ).toString("base64url"),
    "test-signature",
  ].join(".");
}

async function writeCodexCliAuthFile(codexHome: string, apiKey?: string): Promise<void> {
  await fs.mkdir(codexHome, { recursive: true });
  await fs.writeFile(
    path.join(codexHome, "auth.json"),
    `${JSON.stringify(
      apiKey
        ? { auth_mode: "apikey", OPENAI_API_KEY: apiKey }
        : {
            tokens: {
              access_token: "cli-access-token",
              refresh_token: "cli-refresh-token",
              account_id: "account-cli",
            },
          },
    )}\n`,
  );
}

const writeCodexCliApiKeyAuthFile = (home: string) =>
  writeCodexCliAuthFile(home, "cli-auth-json-api-key");

const handoffDefaults = {
  homeScope: "agent" as const,
  subscriptionProfileRequiredError: "profile required",
  subscriptionProfileUnusableError: "profile unusable",
};

function requestMock(account: unknown = null) {
  return vi.fn(async (method: string) =>
    method === "account/read" ? { account, requiresOpenaiAuth: true } : { type: "apiKey" },
  );
}

describe("Codex auth bridge", () => {
  it("rejects unimported agent auth without API-key fallback", async ({ agentDir }) => {
    const codexHome = codexHomeDir(agentDir);
    await writeCodexCliAuthFile(codexHome);
    vi.stubEnv("CODEX_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("CODEX_HOME", "");
    vi.stubEnv("HOME", path.join(agentDir, "empty-home"));

    await expect(
      bridgeStart({
        startOptions: createStartOptions({ headers: {}, commandSource: "managed" }),
        agentDir,
        agentId: "research",
        authRequirement: "api-key",
      }),
    ).rejects.toMatchObject({
      name: "AgentHarnessPreflightError",
      message: expect.stringContaining(
        "openclaw migrate apply codex --from <codex-home> --agent research --include-secrets --item auth:openai --yes",
      ),
    });
  });

  it("preserves API-key fallback over a stale agent auth file", async ({ agentDir }) => {
    await writeCodexCliAuthFile(codexHomeDir(agentDir));
    vi.stubEnv("CODEX_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "ambient-api-key");

    const startOptions = await bridgeStart({
      startOptions: createStartOptions({ env: { OPENAI_API_KEY: "platform-api-key" } }),
      agentDir,
      agentId: "research",
      authRequirement: "api-key",
    });
    expect(startOptions).toMatchObject({
      args: MANAGED_AUTH_ARGS,
      env: { CODEX_HOME: codexHomeDir(agentDir) },
    });

    const request = requestMock();
    await applyAuth({
      client: { request } as never,
      agentDir,
      authRequirement: "api-key",
      startOptions,
    });
    expectApiKeyLogin(request, "platform-api-key", true);
  });

  baseIt("rejects a desktop candidate whose exact marketplace is unavailable", async () => {
    await withTempDir("openclaw-codex-", async (agentDir) => {
      desktop.marketplaceSource.mockResolvedValueOnce(undefined);

      await expect(
        reconcileArtifacts({
          startOptions: createStartOptions({
            command: "/Applications/ChatGPT.app/Contents/Resources/codex",
          }),
          agentDir,
          pluginConfig: { computerUse: { enabled: true, autoInstall: true } },
        }),
      ).rejects.toMatchObject({
        code: "CODEX_COMPUTER_USE_CANDIDATE_ARTIFACTS_UNAVAILABLE",
      });
      expect(desktop.service).not.toHaveBeenCalled();
      expect(desktop.marketplace).not.toHaveBeenCalled();
    });
  });

  baseIt.each([
    { marketplaceSource: "file:///tmp/custom-marketplace" },
    { marketplacePath: "/tmp/custom-marketplace/marketplace.json" },
    { marketplaceName: "custom-marketplace" },
  ])("keeps an exact desktop candidate with configured marketplace selection", async (selector) => {
    await withTempDir("openclaw-codex-computer-use-custom-source-", async (agentDir) => {
      await expect(
        reconcileArtifacts({
          startOptions: createStartOptions({
            command: "/Applications/ChatGPT.app/Contents/Resources/codex",
          }),
          agentDir,
          pluginConfig: {
            computerUse: { enabled: true, autoInstall: true, ...selector },
          },
        }),
      ).resolves.toBeUndefined();
      expect(desktop.marketplace).not.toHaveBeenCalled();
      expect(desktop.service).toHaveBeenCalledOnce();
    });
  });

  it("classifies native client provisioning failures as harness preflight", async () => {
    desktop.marketplace.mockResolvedValueOnce("/managed/openai-bundled");
    desktop.service.mockRejectedValueOnce(new Error("copy failed"));

    await expect(
      reconcileArtifacts({
        startOptions: createStartOptions(),
        agentDir: "/tmp/openclaw-codex-computer-use-failed",
        pluginConfig: { computerUse: { enabled: true, autoInstall: true } },
      }),
    ).rejects.toMatchObject({ name: "AgentHarnessPreflightError", scope: "harness" });
  });

  it("refreshes shared cache once per selected desktop source generation", async ({ agentDir }) => {
    desktop.cache.mockResolvedValue(true);
    const startOptions = createStartOptions({
      command: "/Applications/ChatGPT.app/Contents/Resources/codex",
    });
    const pluginConfig = {
      computerUse: {
        enabled: true,
        autoInstall: false,
        pluginCacheMode: "shared" as const,
      },
    };

    for (const [epoch, fingerprint] of [
      [1, "desktop-x"],
      [1, "desktop-x"],
      [2, "desktop-y"],
    ] as const) {
      await reconcileArtifacts({
        startOptions,
        agentDir,
        pluginConfig,
        desktopGeneration: { epoch, fingerprint },
      });
    }

    expect(desktop.cache.mock.calls.map(([params]) => params.forceRefresh)).toEqual([
      true,
      false,
      true,
    ]);
    expect(desktop.service).not.toHaveBeenCalled();
    expect(desktop.marketplace).not.toHaveBeenCalled();
  });

  it("checks caller authority after queued artifact work", async ({ agentDir }) => {
    const firstMarketplaceStarted = createDeferred<void>();
    const releaseFirstMarketplace = createDeferred<void>();
    let activeMarketplaceCalls = 0;
    let maxActiveMarketplaceCalls = 0;
    desktop.marketplace
      .mockImplementationOnce(async () => {
        activeMarketplaceCalls += 1;
        maxActiveMarketplaceCalls = Math.max(maxActiveMarketplaceCalls, activeMarketplaceCalls);
        firstMarketplaceStarted.resolve();
        try {
          await releaseFirstMarketplace.promise;
          return "/managed/openai-bundled";
        } finally {
          activeMarketplaceCalls -= 1;
        }
      })
      .mockImplementationOnce(async () => {
        activeMarketplaceCalls += 1;
        maxActiveMarketplaceCalls = Math.max(maxActiveMarketplaceCalls, activeMarketplaceCalls);
        activeMarketplaceCalls -= 1;
        return "/managed/openai-bundled";
      });
    let callerCurrent = true;
    const startOptions = createStartOptions();
    const first = reconcileArtifacts({
      startOptions,
      agentDir,
      pluginConfig: { computerUse: { enabled: true, autoInstall: true } },
      desktopGeneration: { epoch: 1, fingerprint: "desktop-x" },
      assertCurrent: () => {
        if (!callerCurrent) {
          throw new Error("caller authority revoked");
        }
      },
    });
    await firstMarketplaceStarted.promise;
    callerCurrent = false;
    const second = reconcileArtifacts({
      startOptions,
      agentDir,
      pluginConfig: { computerUse: { enabled: true, autoInstall: true } },
      desktopGeneration: { epoch: 2, fingerprint: "desktop-y" },
    });
    releaseFirstMarketplace.resolve();

    await expect(first).rejects.toThrow("caller authority revoked");
    await expect(second).resolves.toBeUndefined();
    expect(maxActiveMarketplaceCalls).toBe(1);
    expect(desktop.service).toHaveBeenCalledTimes(1);
  });

  baseIt.each([
    { transport: "stdio" as const, homeScope: "agent" as const, proxy: false, managed: true },
    { transport: "stdio" as const, homeScope: "user" as const, proxy: false, managed: false },
    { transport: "stdio" as const, homeScope: "agent" as const, proxy: true, managed: false },
    { transport: "websocket" as const, homeScope: "agent" as const, proxy: false, managed: false },
    { transport: "unix" as const, homeScope: "agent" as const, proxy: false, managed: false },
  ])(
    "owns unload retention only for managed local starts: $transport/$homeScope/proxy=$proxy",
    async ({ transport, homeScope, proxy, managed }) => {
      const agentDir = agentDirs.make();
      vi.stubEnv("CODEX_HOME", path.join(agentDir, "native-home"));
      const startOptions = createStartOptions({
        transport,
        homeScope,
        args: ["-c", "thread_unload_delay_secs=25", "app-server", ...(proxy ? ["proxy"] : [])],
      });
      const bridged = await bridgeStart({ startOptions, agentDir, authProfileId: null });
      expect(bridged.args).toEqual(
        managed
          ? ["-c", "thread_unload_delay_secs=25", "-c", "thread_unload_delay_secs=0", "app-server"]
          : startOptions.args,
      );
    },
  );

  it("uses the native user Codex home for coexistence mode", async ({ agentDir: root }) => {
    const agentDir = path.join(root, "agent");
    const codexHome = path.join(root, "user-codex-home");
    vi.stubEnv("CODEX_HOME", codexHome);
    const startOptions = createStartOptions({ homeScope: "user" });
    await expect(bridgeStart({ startOptions, agentDir, authProfileId: null })).resolves.toEqual({
      ...startOptions,
      env: { CODEX_HOME: codexHome },
    });
    await fs.access(codexHome);
    await expectPathMissing(codexHomeDir(agentDir));
    await reconcileArtifacts({
      startOptions,
      agentDir,
      pluginConfig: { computerUse: { enabled: true, autoInstall: true } },
    });
    expect(desktop.service).not.toHaveBeenCalled();
    expect(desktop.marketplace).not.toHaveBeenCalled();
  });

  it("preserves explicit CODEX_HOME and HOME overrides", async ({ agentDir }) => {
    const codexHome = path.join(agentDir, "custom-codex-home");
    const nativeHome = path.join(agentDir, "custom-native-home");
    const startOptions = createStartOptions({
      env: { CODEX_HOME: codexHome, HOME: nativeHome, EXISTING: "1" },
      clearEnv: ["CODEX_HOME", "HOME", "FOO"],
    });

    await expect(
      bridgeStart({
        startOptions,
        agentDir,
      }),
    ).resolves.toEqual({
      ...startOptions,
      args: MANAGED_AUTH_ARGS,
      env: {
        CODEX_HOME: codexHome,
        HOME: nativeHome,
        EXISTING: "1",
      },
      clearEnv: ["FOO"],
    });
    await fs.access(codexHome);
    await fs.access(nativeHome);
    expect(startOptions.clearEnv).toEqual(["CODEX_HOME", "HOME", "FOO"]);
    await reconcileArtifacts({
      startOptions,
      agentDir,
      pluginConfig: { computerUse: { enabled: true, autoInstall: true } },
    });
    expect(desktop.service).not.toHaveBeenCalled();
    expect(desktop.marketplace).not.toHaveBeenCalled();
  });

  it("clears inherited API-key env vars when the default Codex profile is subscription auth", async ({
    agentDir,
  }) => {
    const startOptions = createStartOptions({
      env: { EXISTING: "1" },
      clearEnv: ["CODEX_HOME", "HOME", "FOO"],
    });

    upsertAuthProfile({
      agentDir,
      profileId: "openai:default",
      credential: oauthProfile("test", {
        access: "access-token",
        refresh: "refresh-token",
        accountId: "account-123",
      }),
    });

    await expect(
      bridgeStart({
        startOptions,
        agentDir,
      }),
    ).resolves.toEqual({
      ...startOptions,
      args: MANAGED_AUTH_ARGS,
      env: {
        EXISTING: "1",
        CODEX_HOME: codexHomeDir(agentDir),
      },
      clearEnv: ["FOO", "CODEX_API_KEY", "OPENAI_API_KEY"],
    });
    expect(startOptions.clearEnv).toEqual(["CODEX_HOME", "HOME", "FOO"]);
    await expectPathMissing(path.join(agentDir, "harness-auth"));
  });

  baseIt.each(["api-key", "profile"] as const)(
    "clears ambient auth before prepared %s startup",
    async (authKind) => {
      await withTempDir("openclaw-codex-", async (agentDir) => {
        const startOptions = createStartOptions({ clearEnv: ["FOO", "OPENAI_API_KEY"] });
        const bridged = await bridgeStart({
          startOptions,
          agentDir,
          authProfileId: authKind === "api-key" ? null : "openai:prepared",
          preparedAuth:
            authKind === "api-key"
              ? { kind: "api-key", apiKey: "prepared-platform-key" }
              : {
                  kind: "profile",
                  profileId: "openai:prepared",
                  store: { version: 1, profiles: { "openai:prepared": oauthProfile("prepared") } },
                },
        });
        expect(bridged).toEqual({
          ...startOptions,
          args: MANAGED_AUTH_ARGS,
          env: { CODEX_HOME: codexHomeDir(agentDir) },
          clearEnv: ["FOO", "OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"],
        });
        const spawnEnv = resolveCodexAppServerSpawnEnv(bridged, {
          FOO: "ambient",
          CODEX_API_KEY: "ambient-codex-key",
          OPENAI_API_KEY: "ambient-openai-key",
          CODEX_ACCESS_TOKEN: "ambient-access-token",
        });
        expect(spawnEnv).toMatchObject({ CODEX_HOME: codexHomeDir(agentDir) });
        expect(spawnEnv).not.toHaveProperty("FOO");
        expect(spawnEnv).not.toHaveProperty("CODEX_API_KEY");
        expect(spawnEnv).not.toHaveProperty("OPENAI_API_KEY");
        expect(spawnEnv).not.toHaveProperty("CODEX_ACCESS_TOKEN");
      });
    },
  );

  it("applies a prepared API-key handoff without selecting an available OAuth profile", async () => {
    const authProfileStore = profileStore(oauthProfile("subscription"));
    const handoff = await prepareHandoff({
      authRequirement: "api-key",
      resolvedApiKey: "  prepared-platform-key  ",
      authProfileId: "openai:work",
      authProfileStore,
      ...handoffDefaults,
    });
    expect(handoff).toEqual({
      nativeAuthProfile: false,
      preparedAuth: { kind: "api-key", apiKey: "prepared-platform-key" },
    });
    if (handoff.preparedAuth?.kind !== "api-key") {
      throw new Error("Expected API-key handoff");
    }
    const request = vi.fn(async () => ({ type: "apiKey" }));
    await applyAuth({
      client: { request } as never,
      agentDir: "/tmp/openclaw-agent",
      authProfileId: null,
      authProfileStore,
      preparedAuth: handoff.preparedAuth,
    });
    expect(request).toHaveBeenCalledOnce();
    expectApiKeyLogin(request, "prepared-platform-key");
    expect(oauth.refresh).not.toHaveBeenCalled();
  });

  it("isolates prepared token handoffs sharing the same ChatGPT workspace", async () => {
    const snapshotFor = async (token: string) => {
      const authProfileStore = profileStore({ type: "token", provider: "openai", token });
      const handoff = await prepareHandoff({
        authRequirement: "subscription",
        authProfileId: "openai:work",
        authProfileStore,
        agentDir: "/tmp/openclaw-agent",
        ...handoffDefaults,
      });
      expect(handoff).toMatchObject({
        authProfileId: "openai:work",
        nativeAuthProfile: true,
        preparedAuth: { kind: "profile", profileId: "openai:work", store: authProfileStore },
      });
      if (handoff.preparedAuth?.kind !== "profile") {
        throw new Error("Expected profile handoff");
      }
      expect(codexPreparedInferenceAuthKind(handoff.preparedAuth)).toBe("chatgptAuthTokens");
      expect(handoff.preparedAuth.snapshot?.loginParams).toMatchObject({
        type: "chatgptAuthTokens",
        accessToken: token,
        chatgptAccountId: "shared-account",
      });
      return handoff.preparedAuth.snapshot;
    };
    const firstToken = chatgptAccessToken("shared-account", "first-subject");
    const secondToken = chatgptAccessToken("shared-account", "second-subject");
    const first = await snapshotFor(firstToken);
    const second = await snapshotFor(secondToken);
    expect(first?.secretFreeCacheKey).toMatch(/^shared-account:token:sha256:[a-f0-9]{64}$/u);
    expect(second?.secretFreeCacheKey).toMatch(/^shared-account:token:sha256:[a-f0-9]{64}$/u);
    expect(first?.secretFreeCacheKey).not.toBe(second?.secretFreeCacheKey);
    expect(first?.secretFreeCacheKey).not.toContain(firstToken);
    expect(second?.secretFreeCacheKey).not.toContain(secondToken);
  });

  it("preserves inherited keys for an API-key profile", async ({ agentDir }) => {
    const startOptions = createStartOptions({ clearEnv: ["FOO"] });
    const tokenLikeKey = "eyJhbGciOiJub25l.eyJzdWIiOiJjb2RleCJ9.signature123456";

    persistProfile(agentDir, {
      type: "api_key",
      provider: "openai",
      key: tokenLikeKey,
    });

    await expect(
      bridgeStart({
        startOptions,
        ...profile(agentDir),
      }),
    ).resolves.toEqual({
      ...startOptions,
      args: MANAGED_AUTH_ARGS,
      env: {
        CODEX_HOME: codexHomeDir(agentDir),
      },
    });
    const request = vi.fn(async () => ({ type: "apiKey" }));
    await expect(
      applyAuth({
        client: { request } as never,
        agentDir,
        authProfileId: "openai:work",
      }),
    ).resolves.toBeUndefined();
    expectApiKeyLogin(request, tokenLikeKey);
  });

  it("fingerprints token auth-profile secret refs", async ({ agentDir }) => {
    persistProfile(agentDir, {
      type: "token",
      provider: "openai",
      tokenRef: { source: "env", provider: "default", id: "OPENAI_CODEX_TEST_TOKEN" },
      email: "codex@example.test",
    });
    vi.stubEnv("OPENAI_CODEX_TEST_TOKEN", "first-ref-token");
    const first = await authCacheKey(profile(agentDir));

    vi.stubEnv("OPENAI_CODEX_TEST_TOKEN", "second-ref-token");
    const second = await authCacheKey(profile(agentDir));

    expect(first).toMatch(/^codex@example\.test:token:sha256:[a-f0-9]{64}$/);
    expect(second).toMatch(/^codex@example\.test:token:sha256:[a-f0-9]{64}$/);
    expect(second).not.toBe(first);
    expect(first).not.toContain("first-ref-token");
    expect(second).not.toContain("second-ref-token");
  });

  baseIt.each(["credential refresh", "overload retry"] as const)(
    "does not send native login after its caller retires during %s",
    async (phase) => {
      await withTempDir("openclaw-codex-retired-auth-", async (agentDir) => {
        const refreshing = createDeferred<void>();
        const release = createDeferred<void>();
        oauth.refresh.mockImplementationOnce(async () => {
          refreshing.resolve();
          await release.promise;
          return {
            access: chatgptAccessToken("scoped-account"),
            refresh: "refreshed-token",
            expires: Date.now() + 60_000,
            accountId: "scoped-account",
          };
        });
        let current = true;
        const harness = createClientHarness({
          onWrite: (line, send) => {
            const message: { id: number } = JSON.parse(line);
            if (phase === "overload retry" && current) {
              current = false;
              send({ id: message.id, error: { code: -32_001, message: "Server overloaded" } });
            } else {
              send({ id: message.id, result: { type: "chatgptAuthTokens" } });
            }
          },
        });
        const retired = new Error("native login caller retired");
        const authProfileStore: AuthProfileStore = profileStore(
          oauthProfile("test", {
            access: "expired-access",
            refresh: "refresh-token",
            expires: Date.now() - 60_000,
            accountId: "scoped-account",
          }),
        );
        const params = {
          client: harness.client,
          ...profile(agentDir, authProfileStore),
          assertCurrent: () => {
            if (!current) {
              throw retired;
            }
          },
        };
        const run = applyAuth(params);
        const rejection = expect(run).rejects.toBe(retired);
        try {
          await refreshing.promise;
          if (phase === "credential refresh") {
            current = false;
          }
          release.resolve();

          await rejection;
          expect(harness.writes.map((line) => JSON.parse(line).method)).toEqual(
            phase === "credential refresh" ? [] : ["account/login/start"],
          );
        } finally {
          release.resolve();
          harness.client.close();
        }
      });
    },
  );

  it("rejects handoff after post-response retirement", async ({ agentDir }) => {
    let current = true;
    const harness = createClientHarness({
      onWrite: (line, send) => {
        const message = JSON.parse(line) as { id?: string | number };
        if (message.id !== undefined) {
          send({ id: message.id, result: { type: "chatgptAuthTokens" } });
          current = false;
        }
      },
    });
    try {
      persistProfile(
        agentDir,
        oauthProfile("test", {
          access: "access-token",
          refresh: "refresh-token",
          accountId: "account-a",
        }),
      );

      await expect(
        applyAuth({
          client: harness.client,
          ...profile(agentDir),
          assertCurrent: () => {
            if (!current) {
              throw new Error("login owner retired");
            }
          },
        }),
      ).rejects.toThrow("login owner retired");

      expect(harness.writes).toHaveLength(1);
    } finally {
      harness.client.close();
    }
  });

  it("aligns prepared auth across refresh-token rotations", async ({ agentDir }) => {
    const credential = oauthProfile("initial", {
      expires: Date.now() + 60 * 60_000,
      accountId: "rotating-account",
    });
    const f = authFixture(agentDir, credential, true);
    const currentCredential = {
      ...credential,
      refresh: "updated-refresh",
      expires: credential.expires + 60_000,
    };
    f.save(currentCredential);
    oauth.refresh
      .mockImplementationOnce(async () => {
        expect(f.read()).toEqual(currentCredential);
        return rotation("first-rotated");
      })
      .mockResolvedValueOnce(rotation("second-rotated"));
    const first = await f.refresh({
      previousAccountId: "rotating-account",
      authHandoff: authHandoff(credential.access, "rotating-account"),
    });
    expect(first).toEqual(tokenResult("first-rotated-access", "rotating-account"));
    const second = await f.refresh();
    expect(second.accessToken).toBe("second-rotated-access");
    expect(oauth.refresh.mock.calls).toEqual([["updated-refresh"], ["first-rotated-refresh"]]);
    expectProfiles(
      { access: "second-rotated-access", refresh: "second-rotated-refresh" },
      f.store.profiles["openai:work"],
      f.read(),
    );
  });

  it("reuses late rotations on the next client callback", async ({ agentDir }) => {
    vi.useFakeTimers();
    const lateRefresh = createDeferred<AccountRotation>();
    const refreshStarted = createDeferred<void>();
    oauth.refresh
      .mockImplementationOnce(() => {
        refreshStarted.resolve();
        return lateRefresh.promise;
      })
      .mockResolvedValueOnce(rotation("duplicate", { accountId: "account-a" }));
    const harness = createClientHarness({
      onWrite: (line, send) => {
        const message = JSON.parse(line) as { id?: string | number; method?: string };
        if (message.method === "account/login/start" && message.id !== undefined) {
          send({ id: message.id, result: { type: "chatgptAuthTokens" } });
        }
      },
    });
    try {
      persistProfile(agentDir, oauthProfile("initial", { accountId: "account-a" }));
      const authProfileStore = loadStore(agentDir);
      ensureCodexAppServerClientRuntime(harness.client, profile(agentDir, authProfileStore));
      recordCodexAppServerAuthHandoff(
        harness.client,
        await applyAuth({
          client: harness.client,
          ...profile(agentDir, authProfileStore),
        }),
      );

      sendRefresh(harness, "refresh-timeout");
      await refreshStarted.promise;
      await vi.advanceTimersByTimeAsync(9_000);
      expect(JSON.parse(await harness.waitForWrite(1))).toMatchObject({
        id: "refresh-timeout",
        error: { message: expect.stringContaining("token refresh timed out") },
      });

      lateRefresh.resolve(
        rotation("late", {
          expires: Date.now() + 24 * 60 * 60_000,
          accountId: "account-a",
        }),
      );
      await vi.waitFor(() =>
        expect(authProfileStore.profiles["openai:work"]).toMatchObject({
          access: "late-access",
          refresh: "late-refresh",
        }),
      );

      sendRefresh(harness, "refresh-retry");
      expect(JSON.parse(await harness.waitForWrite(2))).toEqual({
        id: "refresh-retry",
        result: tokenResult("late-access", "account-a"),
      });
      expect(oauth.refresh).toHaveBeenCalledTimes(1);

      sendRefresh(harness, "refresh-after-handoff");
      expect(JSON.parse(await harness.waitForWrite(3))).toEqual({
        id: "refresh-after-handoff",
        result: tokenResult("duplicate-access", "account-a"),
      });
      expect(oauth.refresh).toHaveBeenCalledTimes(2);
    } finally {
      harness.client.close();
      vi.useRealTimers();
    }
  });

  baseIt.each([false, true])(
    "rejects same-workspace user replacement before settlement, persisted=%s",
    async (persisted) => {
      const agentDir = agentDirs.make();
      const credential = createCodexTestOAuthProfile("account-a", "approved");
      const f = authFixture(agentDir, credential, persisted);
      oauth.refresh.mockResolvedValueOnce(createCodexTestOAuthProfile("account-a", "other"));
      await expect(
        f.refresh({
          authHandoff: {
            ...authHandoff(credential.access, "account-a"),
            chatgptUserId: "approved",
          },
          previousAccountId: "account-a",
        }),
      ).rejects.toThrow(/user changed|different OAuth account/i);
      expect(oauth.refresh).toHaveBeenCalledTimes(1);
      expect(f.store.profiles["openai:work"]).toEqual(credential);
      if (persisted) {
        expect(f.read()).toEqual(credential);
      }
    },
  );

  baseIt.each([false, true])("rejects workspace rotation for persisted=%s", async (persisted) => {
    const agentDir = agentDirs.make();
    const credential = oauthProfile(
      "initial",
      persisted
        ? { access: chatgptAccessToken("account-a"), expires: Date.now() + 60 * 60_000 }
        : { accountId: "account-a" },
    );
    const f = authFixture(agentDir, credential, persisted);
    oauth.refresh.mockResolvedValueOnce(
      oauthProfile("other", {
        access: persisted ? chatgptAccessToken("account-b") : "other-access",
        accountId: "account-b",
      }),
    );
    await expect(
      f.refresh({
        authHandoff: authHandoff(credential.access, "account-a"),
        previousAccountId: "account-a",
      }),
    ).rejects.toThrow("ChatGPT workspace changed during Codex token refresh");
    expect(persisted ? f.read() : f.store.profiles["openai:work"]).toEqual(credential);
  });

  baseIt.each([
    [
      "conflicting callback",
      () =>
        oauthProfile("opaque", {
          expires: Date.now() + 60 * 60_000,
        }),
      "account-a",
      "account-b",
    ],
    [
      "stale client",
      () => oauthProfile("workspace-b", { accountId: "account-b" }),
      "account-a",
      undefined,
    ],
    [
      "token claims",
      () =>
        oauthProfile("test", {
          access: chatgptAccessToken("workspace-selected"),
          refresh: "workspace-refresh-token",
        }),
      undefined,
      "workspace-original",
    ],
  ] as const)(
    "rejects %s workspace changes before refreshing",
    async (name, makeCredential, handoffAccount, previousAccountId) => {
      const agentDir = agentDirs.make();
      const credential = makeCredential();
      const authProfileStore = profileStore(credential);
      if (!handoffAccount) {
        persistProfile(agentDir, credential);
      }
      await expect(
        refreshTokens({
          ...profile(agentDir, handoffAccount ? authProfileStore : undefined),
          ...(handoffAccount
            ? {
                authHandoff: authHandoff(
                  name === "stale client" ? "workspace-a-access" : credential.access,
                  handoffAccount,
                ),
              }
            : {}),
          previousAccountId,
        }),
      ).rejects.toThrow(
        handoffAccount
          ? "ChatGPT workspace changed before Codex token refresh"
          : /ChatGPT workspace changed.*[Rr]etry/,
      );
      expect(oauth.refresh).not.toHaveBeenCalled();
      expect(authProfileStore.profiles["openai:work"]).toEqual(credential);
    },
  );

  it("does not replace a prepared persisted store changed during refresh", async ({ agentDir }) => {
    const pending = createDeferred<Rotation>();
    oauth.refresh.mockImplementationOnce(() => pending.promise);
    const f = authFixture(
      agentDir,
      oauthProfile("initial", { accountId: "initial-account" }),
      true,
    );
    const refresh = f.refresh();
    await vi.waitFor(() => expect(oauth.refresh).toHaveBeenCalledTimes(1));
    f.store.profiles["openai:work"] = oauthProfile("replacement", {
      accountId: "replacement-account",
    });
    pending.resolve(rotation("rotated"));
    await refresh;
    expect(f.store.profiles["openai:work"]).toMatchObject({
      access: "replacement-access",
      refresh: "replacement-refresh",
      accountId: "replacement-account",
    });
  });

  it("returns validated refresh across a workspace switch", async ({ agentDir }) => {
    const initial = chatgptAccessToken("workspace-a", "initial");
    const refreshed = chatgptAccessToken("workspace-a", "refreshed");
    const replacement = chatgptAccessToken("workspace-b", "replacement");
    const f = authFixture(
      agentDir,
      oauthProfile("initial", {
        access: initial,
        expires: Date.now() - 60_000,
      }),
      true,
    );
    oauth.refresh.mockResolvedValueOnce(rotation("refreshed", { access: refreshed }));
    providerMocks.format.mockImplementationOnce(async ({ context }) => {
      f.save(oauthProfile("replacement", { access: replacement, expires: Date.now() + 60_000 }));
      return context.access;
    });
    expect(await f.refresh()).toMatchObject({
      accessToken: refreshed,
      chatgptAccountId: "workspace-a",
    });
    expect(f.store.profiles["openai:work"]).toMatchObject({
      access: refreshed,
      refresh: "refreshed-refresh",
    });
    expect(f.read()).toMatchObject({ access: replacement, refresh: "replacement-refresh" });
  });

  it("keeps a runtime-external same-account OAuth profile scoped", async ({ agentDir }) => {
    persistProfile(agentDir, oauthProfile("persisted", { accountId: "shared-account" }));
    const credential = {
      ...oauthProfile("scoped", {
        access: "scoped-expired-access",
        expires: Date.now() - 60_000,
        accountId: "shared-account",
      }),
      chatgptPlanType: "pro",
    };
    const f = authFixture(agentDir, credential);
    Object.assign(f.store, {
      runtimeExternalProfileIds: ["openai:work"],
      runtimeExternalProfileIdsAuthoritative: true,
    });
    oauth.refresh.mockResolvedValueOnce(
      rotation("scoped-refreshed", { accountId: "shared-account" }),
    );
    await f.apply();
    expect(oauth.refresh).toHaveBeenCalledWith("scoped-refresh");
    expectTokenLogin(f.request, "scoped-refreshed-access", "shared-account", "pro");
    expect(f.read()).toMatchObject({
      access: "persisted-access",
      refresh: "persisted-refresh",
      accountId: "shared-account",
    });
  });

  it("keeps changed-workspace clones scoped even when emails match", async ({ agentDir }) => {
    const refreshed = chatgptAccessToken("account-a", "refreshed");
    const replacement = chatgptAccessToken("account-b");
    const f = authFixture(
      agentDir,
      oauthProfile("account-a", {
        access: chatgptAccessToken("account-a", "expired"),
        expires: Date.now() - 60_000,
        email: "codex@example.test",
      }),
      true,
    );
    oauth.refresh.mockResolvedValueOnce(
      rotation("account-a-refreshed", { access: refreshed, accountId: "account-a" }),
    );
    expect(f.store.runtimePersistedProfileIds).toContain("openai:work");
    f.save(oauthProfile("account-b", { access: replacement, email: "codex@example.test" }));
    replaceRuntimeAuthProfileStoreSnapshots([{ agentDir, store: f.store }]);
    await f.apply();
    expect(oauth.refresh).toHaveBeenCalledWith("account-a-refresh");
    expectTokenLogin(f.request, refreshed, "account-a");
    expect(f.read()).toMatchObject({ access: replacement, refresh: "account-b-refresh" });
  });

  it("refuses a different user in a selected persisted workspace before startup", async ({
    agentDir,
  }) => {
    const selected = createCodexTestOAuthProfile("account-a", "selected");
    const f = authFixture(agentDir, selected, true);
    const replacement = createCodexTestOAuthProfile("account-a", "other");
    f.save(replacement);
    await expect(f.apply()).rejects.toThrow(/user changed/i);
    expect(f.request).not.toHaveBeenCalled();
    expect(f.read()).toEqual(replacement);
    expect(f.store.profiles["openai:work"]).toEqual(selected);
    f.save(selected);
    await expect(f.apply()).resolves.toMatchObject({ chatgptUserId: "selected" });
    expect(f.request).toHaveBeenCalledTimes(1);
  });

  it("waits only for the selected user's persisted refresh generation before login", async ({
    agentDir,
  }) => {
    const selected = createCodexTestOAuthProfile("account-a", "selected");
    const f = authFixture(agentDir, selected, true);
    const pending = {
      ...selected,
      access:
        "openclaw-oauth-refresh-fence:v1:0123456789abcdef0123456789abcdef:access:966b3c9868d901fac947f55fe076d04718e6cccba878d32da738988519dc4f0b",
      refresh:
        "openclaw-oauth-refresh-fence:v1:0123456789abcdef0123456789abcdef:refresh:de0e150944517140a04f6d429b14c9a2417c228f0a7acc25338fe4373eeeb18f",
      expires: 1,
    };
    f.save(pending);
    f.store.profiles["openai:work"] = { ...selected, refresh: "unrelated-refresh" };
    await expect(f.apply()).rejects.toThrow(/user changed/i);
    expect(oauth.refresh).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    f.store.profiles["openai:work"] = selected;
    const rotated = {
      ...selected,
      access: `${selected.access}-rotated`,
      refresh: "rotated-refresh",
    };
    oauth.refresh.mockResolvedValueOnce(rotated);
    await expect(f.apply()).resolves.toMatchObject({ chatgptUserId: "selected" });
    expectTokenLogin(f.request, rotated.access, "account-a");
    expect(f.read()).toEqual(rotated);
  });

  it("does not settle a scoped rotation over a later sign-in for the same user", async ({
    agentDir,
  }) => {
    const started = createDeferred<void>();
    const pending = createDeferred<AccountRotation>();
    oauth.refresh.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const selected = createCodexTestOAuthProfile("account-a", "selected");
    const f = authFixture(agentDir, { ...selected, expires: 1 });
    const owner = f.apply();
    await started.promise;
    const replacement = {
      ...selected,
      refresh: "replacement-refresh",
      expires: Date.now() + 3_600_000,
    };
    f.store.profiles["openai:work"] = replacement;
    const waiter = f.apply();
    const settled = Promise.allSettled([owner, waiter]);
    pending.resolve({ ...selected, refresh: "rotated-refresh" });
    const [first, second] = await settled;
    expect(first.status).toBe("rejected");
    expect(f.store.profiles["openai:work"]).toBe(replacement);
    expect(second.status).toBe("rejected");
    expect(f.request).not.toHaveBeenCalled();
    expect(oauth.refresh).toHaveBeenCalledTimes(1);
    await expect(f.apply()).resolves.toMatchObject({ chatgptUserId: "selected" });
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(oauth.refresh).toHaveBeenCalledTimes(1);
  });

  it("validates a scoped rotation separately when the incompatible callback starts first", async ({
    agentDir,
  }) => {
    const pending = createDeferred<AccountRotation>();
    const started = createDeferred<void>();
    oauth.refresh.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const expired = oauthProfile("expired", { expires: Date.now() - 60_000 });
    const f = authFixture(agentDir, expired);
    const incompatible = f.refresh({ authHandoff: authHandoff(expired.access, "account-b") });
    await started.promise;
    const startup = f.apply();
    const settled = Promise.allSettled([incompatible, startup]);
    pending.resolve(rotation("refreshed", { accountId: "account-a" }));
    const [rejected, accepted] = await settled;
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ message: expect.stringContaining("workspace changed") }),
    });
    expect(accepted).toEqual({
      status: "fulfilled",
      value: authHandoff("refreshed-access", "account-a"),
    });
    expect(oauth.refresh).toHaveBeenCalledTimes(1);
    expectTokenLogin(f.request, "refreshed-access", "account-a", null);
  });

  it("reuses the scoped startup rotation and validates each refresh callback", async ({
    agentDir,
  }) => {
    const refresh = createDeferred<AccountRotation>();
    const started = createDeferred<void>();
    oauth.refresh.mockImplementationOnce(() => {
      started.resolve();
      return refresh.promise;
    });
    const credential = oauthProfile("expired", { expires: Date.now() - 60_000 });
    const f = authFixture(agentDir, credential);
    const first = f.apply();
    const second = f.apply();
    const compatibleWaiter = f.refresh({
      previousAccountId: "account-a",
      authHandoff: authHandoff(credential.access, "account-a"),
    });
    const incompatibleWaiter = f.refresh({
      authHandoff: authHandoff(credential.access, "account-b"),
    });
    const incompatibleRejection = expect(incompatibleWaiter).rejects.toThrow(
      /ChatGPT workspace changed (?:before|during) Codex token refresh/,
    );
    await started.promise;

    refresh.resolve(
      rotation("refreshed", { accountId: "account-a", expires: Date.now() + 24 * 60 * 60_000 }),
    );

    await expect(Promise.all([first, second])).resolves.toEqual([
      authHandoff("refreshed-access", "account-a"),
      authHandoff("refreshed-access", "account-a"),
    ]);
    expectTokenLogin(f.request, "refreshed-access", "account-a", null, 2);
    await expect(compatibleWaiter).resolves.toEqual(tokenResult("refreshed-access", "account-a"));
    await incompatibleRejection;
    expect(oauth.refresh).toHaveBeenCalledTimes(1);
  });

  it("leaves native app-server auth untouched when auth bridging is disabled", async ({
    agentDir,
  }) => {
    const request = vi.fn(async () => ({ requiresOpenaiAuth: true }));

    vi.stubEnv("OPENAI_API_KEY", "env-api-key");

    await applyAuth({
      client: { request } as never,
      agentDir,
      authProfileId: null,
      startOptions: createStartOptions(),
    });

    expect(request).not.toHaveBeenCalled();
  });

  it("pins remote login to its prepared SecretRef snapshot", async () => {
    const authProfileStore = profileStore({
      type: "api_key",
      provider: "openai",
      keyRef: { source: "env", provider: "default", id: "OPENAI_ROTATING_PREPARED_KEY" },
    });
    const params = {
      agentDir: "/tmp/openclaw-agent",
      authProfileId: "openai:work",
      authProfileStore,
    };
    vi.stubEnv("OPENAI_ROTATING_PREPARED_KEY", "first-prepared-key");
    const first = await authCacheKey(params);
    const handoff = await prepareHandoff({
      ...params,
      ...handoffDefaults,
      requirePreparedAuth: true,
    });
    if (handoff.preparedAuth?.kind !== "profile" || !handoff.preparedAuth.snapshot) {
      throw new Error("Expected prepared remote profile");
    }
    expect(handoff.authProfileId).toBe("openai:work");
    expect(codexPreparedInferenceAuthKind(handoff.preparedAuth)).toBe("apiKey");
    expect(handoff.preparedAuth.snapshot).toEqual({
      loginParams: { type: "apiKey", apiKey: "first-prepared-key" },
      secretFreeCacheKey: `openai:work:${resolveCodexAppServerPreparedApiKeyCacheKey("first-prepared-key")}`,
    });
    vi.stubEnv("OPENAI_ROTATING_PREPARED_KEY", "second-prepared-key");
    const second = await authCacheKey(params);
    expect(first).toMatch(/^openai:work:api_key:sha256:[a-f0-9]{64}$/u);
    expect(second).toMatch(/^openai:work:api_key:sha256:[a-f0-9]{64}$/u);
    expect(second).not.toBe(first);
    expect(first).not.toContain("first-prepared-key");
    expect(second).not.toContain("second-prepared-key");
    const request = vi.fn(async () => ({ type: "apiKey" }));
    await applyAuth({
      ...params,
      client: { request } as never,
      preparedAuth: { ...handoff.preparedAuth, snapshot: handoff.preparedAuth.snapshot },
    });
    expectApiKeyLogin(request, "first-prepared-key");
  });

  baseIt.each([
    ["claim-only", chatgptAccessToken("account-from-jwt"), undefined, undefined],
    ["email-only", "opaque-access-token", undefined, "ChatGPT account ID"],
    [
      "conflicting",
      chatgptAccessToken("workspace-from-token"),
      "workspace-from-profile",
      "different ChatGPT account ID",
    ],
  ])("validates %s OAuth workspace identity", async (_name, access, accountId, error) => {
    const snapshot = prepareSnapshot(
      profile(
        "/tmp/openclaw-agent",
        profileStore(oauthProfile("test", { access, accountId, email: "operator@example.test" })),
      ),
    );
    if (error) {
      await expect(snapshot).rejects.toThrow(error);
    } else {
      await expect(snapshot).resolves.toMatchObject({
        loginParams: { type: "chatgptAuthTokens", chatgptAccountId: "account-from-jwt" },
        chatgptAccountId: "account-from-jwt",
      });
    }
  });

  it("never borrows OS-home OAuth for an isolated home", async ({ agentDir: root }) => {
    const osHome = path.join(root, "os-home");
    const openClawHome = path.join(root, "openclaw-home");
    const agentDir = path.join(openClawHome, "agents", "main", "agent");
    const request = vi.fn(async () => ({ type: "chatgptAuthTokens" }));
    vi.stubEnv("HOME", osHome);
    vi.stubEnv("OPENCLAW_HOME", openClawHome);
    vi.stubEnv("CODEX_HOME", undefined);
    await writeCodexCliAuthFile(path.join(osHome, ".codex"));
    const nativeBefore = await fs.readFile(path.join(osHome, ".codex", "auth.json"));

    await applyAuth({
      client: { request } as never,
      agentDir,
    });

    expect(request).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(osHome, ".codex", "auth.json"))).toEqual(nativeBefore);
    await expectPathMissing(path.join(agentDir, "auth-profiles.json"));
  });

  it("rejects cached-handoff refresh without a profile", async ({ agentDir: root }) => {
    const agentDir = path.join(root, "agent");
    const codexHome = path.join(root, "codex-cli");
    vi.stubEnv("CODEX_HOME", codexHome);
    await writeCodexCliAuthFile(codexHome);
    const nativeBefore = await fs.readFile(path.join(codexHome, "auth.json"));

    await expect(authCacheKey({ agentDir })).resolves.toBeUndefined();
    await expect(
      refreshTokens({
        agentDir,
        authHandoff: authHandoff("fresh-cli-access-token", "account-cli"),
        previousAccountId: "account-cli",
      }),
    ).rejects.toThrow("requires an OAuth auth profile");

    expect(oauth.refresh).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(codexHome, "auth.json"))).toEqual(nativeBefore);
  });

  baseIt.each([
    ["existing ChatGPT account", "account"],
    ["native auth.json", "native"],
    ["cleared environment", "cleared"],
    ["remote connection", "remote"],
  ] as const)("isolates API-key fallback for %s", async (_name, mode) => {
    const root = agentDirs.make();
    const agentDir = path.join(root, "agent");
    const codexHome = path.join(root, "native-cli");
    const account =
      mode === "account"
        ? { type: "chatgpt", email: "codex@example.test", planType: "plus" }
        : null;
    const request = requestMock(account);
    vi.stubEnv("CODEX_HOME", codexHome);
    vi.stubEnv("HOME", path.join(root, "empty-home"));
    vi.stubEnv("CODEX_API_KEY", mode === "native" ? "" : "codex-env-api-key");
    vi.stubEnv("OPENAI_API_KEY", mode === "native" ? "" : "openai-env-api-key");
    if (mode === "native" || mode === "remote") {
      await writeCodexCliApiKeyAuthFile(codexHome);
    }
    const startOptions = createStartOptions({
      ...(mode === "native" ? { env: { CODEX_HOME: path.join(root, "isolated-codex-home") } } : {}),
      ...(mode === "cleared" ? { clearEnv: ["CODEX_API_KEY", "OPENAI_API_KEY"] } : {}),
      ...(mode === "remote"
        ? { transport: "websocket", url: "ws://127.0.0.1:1455", clearEnv: ["FOO"] }
        : {}),
    });
    if (mode === "remote") {
      await expect(bridgeStart({ startOptions, agentDir })).resolves.toBe(startOptions);
      expect(resolveCodexAppServerFallbackApiKeyCacheKey({ startOptions })).toBeUndefined();
    }
    await applyAuth({
      client: { request } as never,
      agentDir,
      authRequirement: "api-key",
      startOptions,
    });
    if (mode === "native") {
      expectApiKeyLogin(request, "cli-auth-json-api-key", true);
    } else if (mode === "account") {
      expect(request).toHaveBeenCalledTimes(1);
      expect(request).toHaveBeenCalledWith(
        "account/read",
        { refreshToken: false },
        expect.anything(),
      );
    } else {
      expect(request).not.toHaveBeenCalled();
    }
  });

  it("fingerprints native auth.json fallback", async ({ agentDir: root }) => {
    const codexHome = path.join(root, "codex-cli");
    vi.stubEnv("CODEX_HOME", codexHome);
    vi.stubEnv("CODEX_API_KEY", "");
    vi.stubEnv("OPENAI_API_KEY", "");

    await writeCodexCliApiKeyAuthFile(codexHome);

    const first = resolveCodexAppServerFallbackApiKeyCacheKey({
      startOptions: createStartOptions(),
    });
    await writeCodexCliAuthFile(codexHome, "second-cli-auth-json-api-key");
    const second = resolveCodexAppServerFallbackApiKeyCacheKey({
      startOptions: createStartOptions(),
    });

    expect(first).toMatch(/^CODEX_AUTH_JSON:sha256:[a-f0-9]{64}$/);
    expect(second).toMatch(/^CODEX_AUTH_JSON:sha256:[a-f0-9]{64}$/);
    expect(second).not.toBe(first);
    expect(first).not.toContain("cli-auth-json-api-key");
    expect(second).not.toContain("second-cli-auth-json-api-key");
  });

  it("rejects retired auth providers before login", async ({ agentDir }) => {
    const request = vi.fn(async () => ({ type: "chatgptAuthTokens" }));

    persistProfile(agentDir, {
      type: "token",
      provider: "openai-codex",
      token: "legacy-access-token",
      email: "legacy-codex@example.test",
    });

    const rejection = await applyAuth({
      client: { request } as never,
      ...profile(agentDir),
    }).catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(Error);
    expect(rejection).toMatchObject({
      code: "selected_auth_profile_unavailable",
      message:
        'Codex app-server auth profile "openai:work" must use the OpenAI auth provider; run "openclaw doctor --fix" to migrate legacy provider IDs.',
    });
    expect(rejection).not.toHaveProperty("status");
    await expect(authCacheKey(profile(agentDir))).resolves.toBeUndefined();
    await expect(prepareSnapshot(profile(agentDir))).resolves.toBeUndefined();
    expect(oauth.refresh).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it("refreshes the owner rather than a stale child clone", async ({ agentDir: root }) => {
    const stateDir = path.join(root, "state");
    const childAgentDir = path.join(stateDir, "agents", "worker", "agent");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_AGENT_DIR", "");
    oauth.refresh.mockResolvedValueOnce({
      access: "main-refreshed-access-token",
      refresh: "main-refreshed-refresh-token",
      expires: Date.now() + 60_000,
      accountId: "account-main",
    });

    await fs.mkdir(childAgentDir, { recursive: true });
    await upsertAuthProfileAsync({
      agentDir: childAgentDir,
      profileId: "openai:work",
      credential: oauthProfile("test", {
        access: "child-stale-access-token",
        refresh: "child-stale-refresh-token",
        expires: Date.now() - 60_000,
        accountId: "account-main",
        email: "main-codex@example.test",
      }),
    });
    await upsertAuthProfileAsync({
      profileId: "openai:work",
      credential: oauthProfile("test", {
        access: "main-current-access-token",
        refresh: "main-owner-refresh-token",
        accountId: "account-main",
        email: "main-codex@example.test",
      }),
    });
    const staleChildProfile = {
      type: "oauth",
      access: "child-stale-access-token",
      refresh: "child-stale-refresh-token",
    };
    expect(readProfile(childAgentDir)).toMatchObject(staleChildProfile);

    await expect(
      refreshTokens({
        agentDir: childAgentDir,
        authProfileId: "openai:work",
      }),
    ).resolves.toEqual({
      accessToken: "main-refreshed-access-token",
      chatgptAccountId: "account-main",
      chatgptPlanType: null,
    });

    expect(oauth.refresh).toHaveBeenCalledWith("main-owner-refresh-token");
    expect(readProfile()).toMatchObject({
      type: "oauth",
      provider: "openai",
      access: "main-refreshed-access-token",
      refresh: "main-refreshed-refresh-token",
    });
    expect(readProfile(childAgentDir)).toMatchObject(staleChildProfile);
  });
});
