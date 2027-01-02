import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../test/helpers/promise.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { commandResult } from "../agents/github-identity.test-support.js";
import {
  inspectGitHubOAuthRecord,
  listGitHubDeviceAuthorizationRecords,
  listGitHubAuthorizationRecords,
  readGitHubDeviceAuthorizationRecord,
  writeGitHubDeviceAuthorizationRecord,
  writeGitHubOAuthRecord,
  type GitHubOAuthRecord,
  type GitHubIdentityScope,
} from "../agents/github-oauth-records.js";
import { clearNativeGitHubTokenCache } from "../agents/github-read-identity.js";
import {
  GitHubAccountMismatchError,
  resolveConfiguredGitHubToolIdentity,
} from "../agents/github-tool-identity.js";
import { createOpenClawTools } from "../agents/openclaw-tools.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GitHubToolIdentityConfig } from "../config/types.tools.js";
import * as processExec from "../process/exec.js";
import * as hiddenSecrets from "../secrets/store/secret-store-hidden-github.js";
import { writeHiddenGitHubSecretRecord } from "../secrets/store/secret-store.js";
import { createDeferredCore as deferred } from "../shared/deferred.js";
import { createOAuthRefreshError } from "../shared/oauth-refresh-outcome.js";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";

const mocks = vi.hoisted(() => ({
  assertCli: vi.fn(),
  clearVerificationCache: vi.fn(),
  verifyCredential: vi.fn(),
  requestDeviceCode: vi.fn(),
  pollDeviceToken: vi.fn(),
  refreshToken: vi.fn(),
  createProfileId: vi.fn(),
  installProfile: vi.fn(),
  refreshProfile: vi.fn(),
  removeProfile: vi.fn(),
  writeOAuthRecord:
    vi.fn<
      (
        write: typeof writeGitHubOAuthRecord,
        record: GitHubOAuthRecord,
        expected?: GitHubOAuthRecord,
      ) => Promise<void>
    >(),
  listAuthorizationRecords:
    vi.fn<
      (
        read: typeof listGitHubAuthorizationRecords,
      ) => ReturnType<typeof listGitHubAuthorizationRecords>
    >(),
  resolveStatus: vi.fn(),
  updateConfig: vi.fn(),
}));

vi.mock("../agents/github-oauth-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/github-oauth-client.js")>()),
  clearGitHubCredentialVerificationCache: mocks.clearVerificationCache,
  verifyGitHubCredential: mocks.verifyCredential,
  requestGitHubOAuthDeviceCode: mocks.requestDeviceCode,
  pollGitHubOAuthDeviceToken: mocks.pollDeviceToken,
  refreshGitHubOAuthToken: mocks.refreshToken,
}));

vi.mock("../agents/github-oauth-records.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/github-oauth-records.js")>();
  return {
    ...actual,
    listGitHubAuthorizationRecords: () =>
      mocks.listAuthorizationRecords(actual.listGitHubAuthorizationRecords),
    writeGitHubOAuthRecord: (record: GitHubOAuthRecord, expected?: GitHubOAuthRecord) =>
      mocks.writeOAuthRecord(actual.writeGitHubOAuthRecord, record, expected),
  };
});

vi.mock("../agents/github-tool-identity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/github-tool-identity.js")>();
  return {
    ...actual,
    createManagedGitHubProfileId: mocks.createProfileId,
    installManagedGitHubProfile: mocks.installProfile,
    refreshManagedGitHubProfile: mocks.refreshProfile,
    removeManagedGitHubProfile: mocks.removeProfile,
    resolveGitHubToolIdentityStatus: mocks.resolveStatus,
  };
});

vi.mock("./github-tool-identity-config.js", () => ({
  updateGitHubToolIdentityConfig: mocks.updateConfig,
}));

vi.mock("./github-cli-preflight.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./github-cli-preflight.js")>();
  return { ...actual, assertGitHubCliAvailable: mocks.assertCli };
});

import { GitHubCliUnavailableError } from "./github-cli-preflight.js";
import { createGitHubOAuthInventoryReader } from "./github-oauth-lifecycle-helpers.js";
import {
  createGitHubOAuthLifecycle,
  installActiveGitHubOAuthLifecycle,
  requestCurrentGitHubOAuthRefresh,
} from "./github-oauth-lifecycle.js";
import { registerGitHubOAuthMaintenanceRetentionTests } from "./github-oauth-lifecycle.retention.test-support.js";
import { registerGitHubOAuthRetirementTests } from "./github-oauth-lifecycle.retirement.test-support.js";
import {
  ACCOUNT,
  configForScope,
  configWithSelectedIdentity,
  identity,
  NEW_PROFILE,
  NOW,
  oauthRecord,
  OLD_PROFILE,
  OTHER_PROFILE,
  statusResult,
  TOKENS,
} from "./github-oauth-lifecycle.test-support.js";

type GitHubOAuthLifecycle = ReturnType<typeof createGitHubOAuthLifecycle>;
type AuthorizedTokens = { status: "authorized"; tokens: typeof TOKENS };
type RefreshedTokens = { status: "refreshed"; tokens: typeof TOKENS };

function holdTokenExchange<T>(mock: typeof mocks.pollDeviceToken) {
  const upstream = deferred<T>();
  const started = deferred();
  mock.mockImplementation(() => {
    started.resolve();
    return upstream.promise;
  });
  return {
    upstream,
    waitFor: (operation: Promise<unknown>) =>
      awaitGateBeforeSettlement(
        started.promise,
        operation,
        "Token exchange settled before dispatch",
      ),
  };
}

const DEVICE_CODE = "d".repeat(40);
const SETUP_FAILED = { status: "failed", reason: "setup_failed" };

const tempDirs = createTempDirTracker();

let currentConfig: OpenClawConfig;
let stateDir: string;
let installedTokens: string[];
let refreshedTokens: string[];
let lifecycleInstances: GitHubOAuthLifecycle[];
let warnings: string[];
let time: ReturnType<typeof createGatewaySchedulerClock>;

function selectedIdentity(
  scope: GitHubIdentityScope,
  agentId = "main",
): GitHubToolIdentityConfig | undefined {
  return resolveConfiguredGitHubToolIdentity({ config: currentConfig, scope, agentId });
}

function setSelectedIdentity(
  scope: GitHubIdentityScope,
  agentId: string,
  nextIdentity: GitHubToolIdentityConfig,
): void {
  currentConfig = configWithSelectedIdentity(currentConfig, scope, agentId, nextIdentity);
}

function createLifecycle(
  options: { getPersistedConfig?: () => Promise<OpenClawConfig> } = {},
): GitHubOAuthLifecycle {
  const lifecycle = createGitHubOAuthLifecycle({
    getConfig: () => currentConfig,
    getPersistedConfig: options.getPersistedConfig ?? (async () => currentConfig),
    warn: (message: string) => {
      warnings.push(message);
    },
    scheduler: createTestGatewayScheduler(time.clock),
  });
  lifecycleInstances.push(lifecycle);
  return lifecycle;
}

async function startAuthorization(lifecycle: GitHubOAuthLifecycle, scope: GitHubIdentityScope) {
  return await lifecycle.startAuthorization({ scope, agentId: "main" });
}

async function refreshFixture(record: Partial<GitHubOAuthRecord> = {}, author = true) {
  const configured = identity(OLD_PROFILE, { oauth: true, author });
  currentConfig = configForScope("system", configured);
  await writeGitHubOAuthRecord(oauthRecord(OLD_PROFILE, record));
  mocks.refreshToken.mockResolvedValue({ status: "refreshed", tokens: TOKENS });
  return { configured, lifecycle: createLifecycle() };
}

async function expectStoredOAuth(profileId: string, record: Record<string, unknown>) {
  expect(await inspectGitHubOAuthRecord(profileId)).toMatchObject({ state: "valid", record });
}

async function advanceToPoll(requestId: string): Promise<void> {
  const record = await readGitHubDeviceAuthorizationRecord(requestId);
  if (!record) {
    throw new Error("expected device authorization record");
  }
  time.setTime(record.nextPollAtMs);
}

beforeEach(() => {
  closeOpenClawStateDatabaseForTest();
  stateDir = tempDirs.make("openclaw-github-oauth-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  time = createGatewaySchedulerClock(NOW);
  vi.spyOn(Date, "now").mockImplementation(time.clock.now);
  currentConfig = configForScope("system");
  clearNativeGitHubTokenCache();
  vi.spyOn(processExec, "runCommandBuffered").mockResolvedValue(commandResult("", 1));
  installedTokens = [];
  refreshedTokens = [];
  lifecycleInstances = [];
  warnings = [];

  for (const mock of Object.values(mocks)) {
    mock.mockReset();
  }
  mocks.requestDeviceCode.mockResolvedValue({
    deviceCode: DEVICE_CODE,
    userCode: "ABCD-EFGH",
    verificationUri: "https://github.com/login/device",
    expiresInSeconds: 900,
    intervalSeconds: 5,
  });
  mocks.createProfileId.mockReturnValue(NEW_PROFILE);
  mocks.removeProfile.mockResolvedValue(undefined);
  mocks.refreshProfile.mockImplementation(async ({ token, assertCurrent }) => {
    assertCurrent?.();
    refreshedTokens.push(token);
    return ACCOUNT;
  });
  mocks.writeOAuthRecord.mockImplementation((write, record, expected) => write(record, expected));
  mocks.listAuthorizationRecords.mockImplementation((read) => read());
  mocks.resolveStatus.mockImplementation(async ({ selectedScope }) => statusResult(selectedScope));
  mocks.installProfile.mockImplementation(async ({ token, commitConfig }) => {
    installedTokens.push(token);
    await commitConfig(ACCOUNT);
    return ACCOUNT;
  });
  mocks.updateConfig.mockImplementation(async (params) => {
    const current = selectedIdentity(params.scope, params.agentId);
    if (!isDeepStrictEqual(current ?? null, params.expectedIdentity ?? null)) {
      throw new Error("GitHub identity changed while setup was in progress.");
    }
    if (!params.identity) {
      throw new Error("test mutation requires an identity");
    }
    setSelectedIdentity(params.scope, params.agentId, params.identity);
    return currentConfig;
  });
});

afterEach(async () => {
  await Promise.allSettled(lifecycleInstances.map(async (lifecycle) => await lifecycle.stop()));
  vi.restoreAllMocks();
  try {
    await closeStateDatabaseForTest();
    tempDirs.cleanup();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("offers only receipt observation after native configuration is authoritatively absent", async () => {
  const buildListing = (config = currentConfig) =>
    createOpenClawTools({
      config,
      githubPublicationAvailable: true,
      githubPublicationConfigurationAware: true,
      requesterAgentIdOverride: "main",
      senderIsOwner: false,
    });
  vi.stubEnv("GH_TOKEN", undefined);
  vi.stubEnv("GITHUB_TOKEN", undefined);
  const native = vi
    .spyOn(processExec, "runCommandBuffered")
    .mockImplementation(async (argv) =>
      commandResult(argv[2] === "status" ? '{"hosts":{}}' : "", argv[2] === "status" ? 0 : 1),
    );
  const lifecycle = createLifecycle();
  lifecycle.start();
  await time.wake();
  const tools = buildListing();
  expect(tools.find((tool) => tool.name === "github_publish")?.parameters).toMatchObject({
    properties: { action: { enum: ["readiness"] } },
    required: ["action"],
  });
  expect(tools.some((tool) => tool.name === "github_identity_status")).toBe(true);
  const configuredCases: OpenClawConfig[] = [
    { tools: { github: identity(OLD_PROFILE) } },
    { agents: { entries: { main: { tools: { github: identity(OLD_PROFILE) } } } } },
    { agents: { entries: { main: {}, publisher: { tools: { github: identity(OLD_PROFILE) } } } } },
  ];
  for (const config of configuredCases) {
    const configured = buildListing(config);
    expect(configured.find((tool) => tool.name === "github_publish")?.parameters).toMatchObject({
      properties: { action: { enum: expect.arrayContaining(["publish"]) } },
    });
  }
  expect(native.mock.calls.map(([argv]) => argv.slice(0, 3).join(" "))).toEqual([
    "gh auth token",
    "gh auth status",
  ]);
  await time.advanceBy(10 * 60_000);
  expect(native).toHaveBeenCalledTimes(2);
  clearNativeGitHubTokenCache();
  native.mockResolvedValue(commandResult("", 1));
  const unknown = buildListing();
  expect(unknown.find((tool) => tool.name === "github_publish")?.parameters).toMatchObject({
    properties: { action: { enum: expect.arrayContaining(["publish"]) } },
  });
  await time.advanceBy(60_000);
  expect(native).toHaveBeenCalledTimes(4);
});

describe("GitHub OAuth authorization lifecycle", () => {
  it("rejects a missing GitHub CLI before requesting a device code", async () => {
    mocks.assertCli.mockImplementationOnce(() => {
      throw new GitHubCliUnavailableError();
    });
    const lifecycle = createLifecycle();

    await expect(startAuthorization(lifecycle, "agent")).rejects.toThrow(
      "GitHub CLI (`gh`) is required on the Gateway host. Install it and retry.",
    );
    expect(mocks.requestDeviceCode).not.toHaveBeenCalled();
    expect(await listGitHubDeviceAuthorizationRecords()).toEqual([]);
  });

  it.each(["identity change", "shutdown"])(
    "does not request a device code after %s during CLI preflight",
    async (change) => {
      const preflight = deferred();
      mocks.assertCli.mockReturnValueOnce(preflight.promise);
      const lifecycle = createLifecycle();
      const starting = startAuthorization(lifecycle, "system");
      const refused = expect(starting).rejects.toThrow();
      try {
        if (change === "shutdown") {
          await lifecycle.stop();
        } else {
          setSelectedIdentity("system", "main", identity(OTHER_PROFILE));
        }
      } finally {
        preflight.resolve();
      }
      await refused;
      expect(mocks.requestDeviceCode).not.toHaveBeenCalled();
      expect(await listGitHubDeviceAuthorizationRecords()).toEqual([]);
    },
  );

  registerGitHubOAuthRetirementTests({
    createLifecycle: () => {
      currentConfig = configForScope("agent");
      return createLifecycle();
    },
    replaceIdentity: () => setSelectedIdentity("agent", "main", identity(OTHER_PROFILE)),
    getConfig: () => currentConfig,
    advanceToPoll,
    mocks,
  });

  it("records an exact agent-scope CAS snapshot and delays the initial poll", async () => {
    const scope = "agent";
    const expected = identity(OLD_PROFILE, { author: true });
    currentConfig = configForScope(scope, expected);
    const lifecycle = createLifecycle();

    const started = await startAuthorization(lifecycle, scope);
    const stored = await readGitHubDeviceAuthorizationRecord(started.requestId);

    expect(stored).toEqual({
      version: 1,
      requestId: started.requestId,
      deviceCode: DEVICE_CODE,
      userCode: "ABCD-EFGH",
      verificationUri: "https://github.com/login/device",
      createdAtMs: NOW,
      expiresAtMs: NOW + 900_000,
      pollIntervalMs: 5_000,
      nextPollAtMs: NOW + 5_000,
      agentId: "main",
      scope,
      expectedIdentity: expected,
      agentLifecycleBinding: {
        agentId: "main",
        provenance: null,
      },
    });
    expect(await lifecycle.pollAuthorization(started.requestId)).toEqual({
      status: "pending",
      retryAfterMs: 5_000,
    });
    expect(mocks.pollDeviceToken).not.toHaveBeenCalled();
  });

  it("preserves custom Git author data when reconnecting an existing identity", async () => {
    const previous = identity(OLD_PROFILE, { oauth: true, author: true });
    currentConfig = configForScope("system", previous);
    const lifecycle = createLifecycle();
    const started = await startAuthorization(lifecycle, "system");
    mocks.pollDeviceToken.mockResolvedValue({ status: "authorized", tokens: TOKENS });
    await advanceToPoll(started.requestId);

    await lifecycle.pollAuthorization(started.requestId);

    expect(selectedIdentity("system")).toEqual({
      profileId: NEW_PROFILE,
      kind: "oauth",
      gitAuthor: previous.gitAuthor,
    });
  });

  it("applies pending and cumulative server slow_down intervals to the durable record", async () => {
    const lifecycle = createLifecycle();
    const started = await startAuthorization(lifecycle, "system");
    mocks.pollDeviceToken
      .mockResolvedValueOnce({ status: "authorization_pending" })
      .mockResolvedValueOnce({ status: "slow_down" })
      .mockResolvedValueOnce({ status: "slow_down", intervalSeconds: 20 })
      .mockResolvedValueOnce({ status: "slow_down", intervalSeconds: 12 });

    for (const [status, retryAfterMs] of [
      ["pending", 5_000],
      ["slow_down", 10_000],
      ["slow_down", 20_000],
      ["slow_down", 25_000],
    ]) {
      await advanceToPoll(started.requestId);
      await expect(lifecycle.pollAuthorization(started.requestId)).resolves.toEqual({
        status,
        retryAfterMs,
      });
    }
    expect(await readGitHubDeviceAuthorizationRecord(started.requestId)).toMatchObject({
      pollIntervalMs: 25_000,
      nextPollAtMs: NOW + 65_000,
    });
  });

  it.each([
    [{ status: "access_denied" }, { status: "access_denied" }],
    [{ status: "expired_token" }, { status: "expired" }],
    [{ status: "error", code: "incorrect_device_code" }, { status: "incorrect_device_code" }],
    [
      { status: "error", code: "device_flow_disabled" },
      { status: "failed", reason: "setup_failed" },
    ],
  ] as const)(
    "returns typed terminal state %# and deletes pending state",
    async (upstream, expected) => {
      const lifecycle = createLifecycle();
      const started = await startAuthorization(lifecycle, "system");
      mocks.pollDeviceToken.mockResolvedValue(upstream);
      await advanceToPoll(started.requestId);

      await expect(lifecycle.pollAuthorization(started.requestId)).resolves.toEqual(expected);
      expect(await readGitHubDeviceAuthorizationRecord(started.requestId)).toBeUndefined();
    },
  );

  it("keeps a network failure retryable without exposing upstream diagnostics", async () => {
    const lifecycle = createLifecycle();
    const started = await startAuthorization(lifecycle, "system");
    mocks.pollDeviceToken.mockRejectedValue(new Error("access-token-secret upstream failure"));
    await advanceToPoll(started.requestId);

    await expect(lifecycle.pollAuthorization(started.requestId)).resolves.toEqual({
      status: "network_error",
      retryAfterMs: 5_000,
    });
    expect(await readGitHubDeviceAuthorizationRecord(started.requestId)).toMatchObject({
      nextPollAtMs: NOW + 10_000,
    });
  });

  it("expires locally without polling GitHub", async () => {
    const lifecycle = createLifecycle();
    const started = await startAuthorization(lifecycle, "system");
    const stored = await readGitHubDeviceAuthorizationRecord(started.requestId);
    if (!stored) {
      throw new Error("expected device authorization record");
    }
    time.setTime(stored.expiresAtMs);

    await expect(lifecycle.pollAuthorization(started.requestId)).resolves.toEqual({
      status: "expired",
    });
    expect(mocks.pollDeviceToken).not.toHaveBeenCalled();
    expect(await readGitHubDeviceAuthorizationRecord(started.requestId)).toBeUndefined();
  });

  it("installs a secret-free agent OAuth generation and removes pending state", async () => {
    const scope = "agent";
    currentConfig = configForScope(scope);
    const lifecycle = createLifecycle();
    const started = await startAuthorization(lifecycle, scope);
    mocks.pollDeviceToken.mockResolvedValue({ status: "authorized", tokens: TOKENS });
    await advanceToPoll(started.requestId);

    const result = await lifecycle.pollAuthorization(started.requestId);

    expect(result).toEqual({ status: "success", githubStatus: statusResult(scope) });
    expect(JSON.stringify(result)).not.toContain(TOKENS.accessToken);
    expect(JSON.stringify(result)).not.toContain(TOKENS.refreshToken);
    expect(installedTokens).toEqual([TOKENS.accessToken]);
    expect(await readGitHubDeviceAuthorizationRecord(started.requestId)).toBeUndefined();
    expect(selectedIdentity(scope)).toEqual({
      profileId: NEW_PROFILE,
      kind: "oauth",
      gitAuthor: {
        name: ACCOUNT.login,
        email: `${ACCOUNT.accountId}+${ACCOUNT.login}@users.noreply.github.com`,
      },
    });
    expect(await inspectGitHubOAuthRecord(NEW_PROFILE)).toEqual({
      state: "valid",
      record: expect.objectContaining({
        profileId: NEW_PROFILE,
        scope,
        agentId: "main",
        accountId: ACCOUNT.accountId,
        login: ACCOUNT.login,
        refreshToken: TOKENS.refreshToken,
        scopes: TOKENS.scopes,
      }),
    });
  });

  it("singleflights concurrent polls for one request", async () => {
    const lifecycle = createLifecycle();
    const started = await startAuthorization(lifecycle, "system");
    const { upstream, waitFor } = holdTokenExchange<{
      status: "authorization_pending";
    }>(mocks.pollDeviceToken);
    await advanceToPoll(started.requestId);

    const first = lifecycle.pollAuthorization(started.requestId);
    const second = lifecycle.pollAuthorization(started.requestId);
    expect(second).toBe(first);
    await waitFor(first);
    expect(mocks.pollDeviceToken).toHaveBeenCalledOnce();
    upstream.resolve({ status: "authorization_pending" });
    await expect(first).resolves.toMatchObject({ status: "pending" });
  });

  it("fences an in-flight token exchange after the operator cancels", async () => {
    const lifecycle = createLifecycle();
    const started = await startAuthorization(lifecycle, "system");
    const { upstream, waitFor } = holdTokenExchange<AuthorizedTokens>(mocks.pollDeviceToken);
    await advanceToPoll(started.requestId);

    const result = lifecycle.pollAuthorization(started.requestId);
    await waitFor(result);
    expect(await lifecycle.cancelAuthorizationAsync(started.requestId)).toBe(true);
    upstream.resolve({ status: "authorized", tokens: TOKENS });

    await expect(result).resolves.toEqual({ status: "expired" });
    expect(mocks.installProfile).not.toHaveBeenCalled();
    expect(await readGitHubDeviceAuthorizationRecord(started.requestId)).toBeUndefined();
  });

  it.each(["cancellation", "expiry"] as const)(
    "fences profile installation when %s wins before commit",
    async (race) => {
      const lifecycle = createLifecycle();
      const started = await startAuthorization(lifecycle, "system");
      const installStarted = deferred();
      const continueInstall = deferred();
      mocks.pollDeviceToken.mockResolvedValue({ status: "authorized", tokens: TOKENS });
      mocks.installProfile.mockImplementationOnce(async ({ token, commitConfig }) => {
        installedTokens.push(token);
        installStarted.resolve();
        await continueInstall.promise;
        await commitConfig(ACCOUNT);
        return ACCOUNT;
      });
      await advanceToPoll(started.requestId);

      const result = lifecycle.pollAuthorization(started.requestId);
      await installStarted.promise;
      if (race === "cancellation") {
        expect(await lifecycle.cancelAuthorizationAsync(started.requestId)).toBe(true);
      } else {
        time.setTime((await readGitHubDeviceAuthorizationRecord(started.requestId))!.expiresAtMs);
      }
      continueInstall.resolve();

      await expect(result).resolves.toEqual({ status: "failed", reason: "setup_failed" });
      expect(selectedIdentity("system")).toBeUndefined();
      expect(await inspectGitHubOAuthRecord(NEW_PROFILE)).toEqual({ state: "missing" });
      expect(mocks.removeProfile).toHaveBeenCalledOnce();
    },
  );

  it("reports cancellation as too late once the config commit starts", async () => {
    const lifecycle = createLifecycle();
    const started = await startAuthorization(lifecycle, "system");
    const commitStarted = deferred();
    const continueCommit = deferred();
    mocks.pollDeviceToken.mockResolvedValue({ status: "authorized", tokens: TOKENS });
    mocks.updateConfig.mockImplementationOnce(async (params) => {
      commitStarted.resolve();
      await continueCommit.promise;
      setSelectedIdentity(params.scope, params.agentId, params.identity);
      return currentConfig;
    });
    await advanceToPoll(started.requestId);

    const result = lifecycle.pollAuthorization(started.requestId);
    await commitStarted.promise;
    expect(await lifecycle.cancelAuthorizationAsync(started.requestId)).toBe(false);
    continueCommit.resolve();

    await expect(result).resolves.toEqual({
      status: "success",
      githubStatus: statusResult("system"),
    });
    expect(selectedIdentity("system")).toMatchObject({ profileId: NEW_PROFILE, kind: "oauth" });
    expect(await readGitHubDeviceAuthorizationRecord(started.requestId)).toBeUndefined();
  });

  it("rejects an authorization whose selected identity changes while polling", async () => {
    const lifecycle = createLifecycle();
    const started = await startAuthorization(lifecycle, "system");
    const upstream = deferred<{ status: "authorized"; tokens: typeof TOKENS }>();
    mocks.pollDeviceToken.mockReturnValue(upstream.promise);
    await advanceToPoll(started.requestId);

    const result = lifecycle.pollAuthorization(started.requestId);
    setSelectedIdentity("system", "main", identity(OTHER_PROFILE));
    upstream.resolve({ status: "authorized", tokens: TOKENS });

    await expect(result).resolves.toEqual({ status: "failed", reason: "identity_changed" });
    expect(mocks.installProfile).not.toHaveBeenCalled();
    expect(await readGitHubDeviceAuthorizationRecord(started.requestId)).toBeUndefined();
  });

  it.each(["install", "config"] as const)(
    "rolls back pending and metadata state after initial %s failure",
    async (failure) => {
      const lifecycle = createLifecycle();
      const started = await startAuthorization(lifecycle, "system");
      mocks.pollDeviceToken.mockResolvedValue({ status: "authorized", tokens: TOKENS });
      if (failure === "install") {
        mocks.installProfile.mockRejectedValue(new Error("profile install failed"));
      } else {
        mocks.updateConfig.mockRejectedValue(new Error("config CAS failed"));
      }
      await advanceToPoll(started.requestId);

      await expect(lifecycle.pollAuthorization(started.requestId)).resolves.toEqual(SETUP_FAILED);
      expect(await readGitHubDeviceAuthorizationRecord(started.requestId)).toBeUndefined();
      expect(await inspectGitHubOAuthRecord(NEW_PROFILE)).toEqual({ state: "missing" });
      expect(selectedIdentity("system")).toBeUndefined();
      expect(mocks.removeProfile).toHaveBeenCalledWith(expect.stringContaining(NEW_PROFILE));
    },
  );

  it.each(["config write", "staging cleanup"] as const)(
    "preserves an initial OAuth generation when %s throws after config committed",
    async (failure) => {
      const lifecycle = createLifecycle();
      const started = await startAuthorization(lifecycle, "system");
      mocks.pollDeviceToken.mockResolvedValue({ status: "authorized", tokens: TOKENS });
      if (failure === "config write") {
        mocks.updateConfig.mockImplementationOnce(async (params) => {
          setSelectedIdentity(params.scope, params.agentId, params.identity);
          throw new Error("config write outcome unknown");
        });
      } else {
        mocks.installProfile.mockImplementationOnce(async ({ commitConfig }) => {
          await commitConfig(ACCOUNT);
          throw new Error("staging cleanup failed after commit");
        });
      }
      await advanceToPoll(started.requestId);

      await expect(lifecycle.pollAuthorization(started.requestId)).resolves.toEqual({
        status: "success",
        githubStatus: statusResult("system"),
      });
      expect(selectedIdentity("system")).toMatchObject({ profileId: NEW_PROFILE, kind: "oauth" });
      expect(await inspectGitHubOAuthRecord(NEW_PROFILE)).toMatchObject({ state: "valid" });
      expect(mocks.removeProfile).not.toHaveBeenCalled();
    },
  );

  it("retains an ambiguous initial commit until authoritative config becomes readable", async () => {
    const runtimeBefore = configForScope("system");
    currentConfig = runtimeBefore;
    let persisted = runtimeBefore;
    let persistedReadable = false;
    const lifecycle = createLifecycle({
      getPersistedConfig: async () => {
        if (!persistedReadable) {
          throw new Error("persisted config temporarily unreadable");
        }
        return persisted;
      },
    });
    const started = await startAuthorization(lifecycle, "system");
    mocks.pollDeviceToken.mockResolvedValue({ status: "authorized", tokens: TOKENS });
    mocks.updateConfig.mockImplementationOnce(async (params) => {
      const next = structuredClone(runtimeBefore);
      next.tools ??= {};
      next.tools.github = params.identity;
      persisted = next;
      throw new Error("persisted write completed but response was lost");
    });
    await advanceToPoll(started.requestId);

    await expect(lifecycle.pollAuthorization(started.requestId)).resolves.toEqual(SETUP_FAILED);
    expect(currentConfig).toEqual(runtimeBefore);
    await expectStoredOAuth(NEW_PROFILE, { pendingInitial: { requestId: started.requestId } });

    await lifecycle.maintain();
    await expectStoredOAuth(NEW_PROFILE, { pendingInitial: { requestId: started.requestId } });

    persistedReadable = true;
    await lifecycle.maintain();
    expect(await inspectGitHubOAuthRecord(NEW_PROFILE)).toEqual({
      state: "valid",
      record: expect.not.objectContaining({ pendingInitial: expect.anything() }),
    });
    currentConfig = persisted;
    expect(selectedIdentity("system")).toMatchObject({ profileId: NEW_PROFILE, kind: "oauth" });
    expect(mocks.removeProfile).not.toHaveBeenCalled();
  });

  it.each([
    { entry: "failed commit", change: "runtime config" },
    { entry: "maintenance", change: "in-place config" },
    { entry: "maintenance", change: "pending record" },
  ] as const)(
    "preserves newer $change while $entry awaits persisted config",
    async ({ entry, change }) => {
      const readStarted = deferred();
      const persistedRead = deferred<OpenClawConfig>();
      const lifecycle = createLifecycle({
        getPersistedConfig: () => {
          readStarted.resolve();
          return persistedRead.promise;
        },
      });
      let operation: Promise<unknown>;
      if (entry === "failed commit") {
        const started = await startAuthorization(lifecycle, "system");
        mocks.pollDeviceToken.mockResolvedValue({ status: "authorized", tokens: TOKENS });
        mocks.updateConfig.mockImplementationOnce(async (params) => {
          setSelectedIdentity(params.scope, params.agentId, params.identity);
          throw new Error("config write outcome unknown");
        });
        await advanceToPoll(started.requestId);
        operation = lifecycle.pollAuthorization(started.requestId);
      } else {
        currentConfig = configForScope("system", identity(NEW_PROFILE, { oauth: true }));
        await writeGitHubOAuthRecord(
          oauthRecord(NEW_PROFILE, {
            pendingInitial: {
              requestId: `github-device-${"4".repeat(32)}`,
              scope: "system",
              agentId: "main",
              expectedIdentity: null,
            },
          }),
        );
        operation = lifecycle.maintain();
      }
      await awaitGateBeforeSettlement(
        readStarted.promise,
        operation,
        "initial reconciliation settled before reading persisted config",
      );
      const persisted = structuredClone(currentConfig);
      try {
        if (change === "runtime config") {
          setSelectedIdentity("system", "main", identity(OTHER_PROFILE, { oauth: true }));
        } else if (change === "in-place config") {
          currentConfig.tools ??= {};
          currentConfig.tools.github = identity(OTHER_PROFILE, { oauth: true });
        } else {
          const current = await inspectGitHubOAuthRecord(NEW_PROFILE);
          if (current.state !== "valid" || !current.record.pendingInitial) {
            throw new Error("expected pending initial record");
          }
          await writeGitHubOAuthRecord({
            ...current.record,
            pendingInitial: {
              ...current.record.pendingInitial,
              requestId: `github-device-${"5".repeat(32)}`,
            },
          });
        }
        const expected = await inspectGitHubOAuthRecord(NEW_PROFILE);
        persistedRead.resolve(persisted);
        const result = await operation;
        if (entry === "failed commit") {
          expect(result).toEqual({ status: "failed", reason: "setup_failed" });
        }
        expect(await inspectGitHubOAuthRecord(NEW_PROFILE)).toEqual(expected);
        expect(mocks.removeProfile).not.toHaveBeenCalled();
      } finally {
        persistedRead.resolve(persisted);
        await operation;
      }
    },
  );

  it("replaces an older pending authorization for the same exact scope only", async () => {
    const lifecycle = createLifecycle();
    const systemFirst = await startAuthorization(lifecycle, "system");
    const agent = await startAuthorization(lifecycle, "agent");
    const systemSecond = await startAuthorization(lifecycle, "system");

    expect(await readGitHubDeviceAuthorizationRecord(systemFirst.requestId)).toBeUndefined();
    expect(await readGitHubDeviceAuthorizationRecord(agent.requestId)).toBeDefined();
    expect(await readGitHubDeviceAuthorizationRecord(systemSecond.requestId)).toBeDefined();
  });
});

describe("GitHub OAuth refresh and maintenance", () => {
  it("discovers device and OAuth records in one owner read and reuses the inventory", async () => {
    await writeGitHubOAuthRecord(oauthRecord(OLD_PROFILE));
    const reads = vi.spyOn(hiddenSecrets, "listHiddenGitHubSecretRecords");
    const inventory = createGitHubOAuthInventoryReader(() => {});
    try {
      const first = await inventory.read();
      expect(first.oauthRecords.map(({ profileId }) => profileId)).toEqual([OLD_PROFILE]);
      expect(first.deviceRecords).toEqual([]);
      expect(await inventory.read()).toBe(first);
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      inventory.close();
    }
  });

  it("keeps OAuth inventory through unrelated writes and retains writes during an awaited scan", async () => {
    const inventory = createGitHubOAuthInventoryReader(() => {});
    const scanned = deferred();
    const release = deferred();
    try {
      expect((await inventory.read()).oauthRecords).toEqual([]);
      const scans = mocks.listAuthorizationRecords.mock.calls.length;
      writeConfigMachineState("test.oauth-unrelated", true);
      expect((await inventory.read()).oauthRecords).toEqual([]);
      expect(mocks.listAuthorizationRecords).toHaveBeenCalledTimes(scans);

      await writeGitHubOAuthRecord(oauthRecord(OLD_PROFILE));
      mocks.listAuthorizationRecords.mockImplementationOnce(async (read) => {
        const rows = await read();
        scanned.resolve();
        await release.promise;
        return rows;
      });
      const pending = inventory.read();
      await awaitGateBeforeSettlement(
        scanned.promise,
        pending,
        "OAuth inventory read settled before reaching the scan barrier",
      );
      await writeGitHubOAuthRecord(oauthRecord(NEW_PROFILE));
      release.resolve();
      await pending;
      expect((await inventory.read()).oauthRecords.map(({ profileId }) => profileId)).toEqual([
        OLD_PROFILE,
        NEW_PROFILE,
      ]);
      const scansBeforeClose = mocks.listAuthorizationRecords.mock.calls.length;
      await closeOpenClawStateDatabaseAsync();
      expect((await inventory.read()).oauthRecords.map(({ profileId }) => profileId)).toEqual([
        OLD_PROFILE,
        NEW_PROFILE,
      ]);
      expect(mocks.listAuthorizationRecords).toHaveBeenCalledTimes(scansBeforeClose + 1);
    } finally {
      release.resolve();
      inventory.close();
    }
  });

  registerGitHubOAuthMaintenanceRetentionTests({
    refreshFixture,
    createLifecycle,
    getContext: () => ({ currentConfig, time, refreshedTokens }),
    selectedIdentity,
    expectStoredOAuth,
    mocks,
  });

  it("respects refresh skew and marks transient and terminal refresh failures", async () => {
    const configured = identity(OLD_PROFILE, { oauth: true, author: true });
    currentConfig = configForScope("system", configured);
    const lifecycle = createLifecycle();

    await writeGitHubOAuthRecord(
      oauthRecord(OLD_PROFILE, { accessExpiresAtMs: NOW + 10 * 60_000 + 1 }),
    );
    await lifecycle.refreshEffectiveIdentity("main");
    expect(mocks.refreshToken).not.toHaveBeenCalled();

    await writeGitHubOAuthRecord(oauthRecord(OLD_PROFILE));
    mocks.refreshToken.mockRejectedValueOnce(new Error("network unavailable"));
    await lifecycle.refreshEffectiveIdentity("main");
    await expectStoredOAuth(OLD_PROFILE, { refreshFailure: "failed" });

    await writeGitHubOAuthRecord(oauthRecord(OLD_PROFILE));
    mocks.refreshToken.mockResolvedValueOnce({ status: "error", code: "bad_refresh_token" });
    await lifecycle.refreshEffectiveIdentity("main");
    await expectStoredOAuth(OLD_PROFILE, { refreshFailure: "expired" });
  });

  it("warns with the re-auth path when a refresh failure cannot be retried safely", async () => {
    const configured = identity(OLD_PROFILE, { oauth: true, author: true });
    currentConfig = configForScope("system", configured);
    await writeGitHubOAuthRecord(oauthRecord(OLD_PROFILE));
    const lifecycle = createLifecycle();
    mocks.refreshToken.mockRejectedValueOnce(
      createOAuthRefreshError("GitHub OAuth token refresh failed", {
        version: 1,
        phase: "token-response",
        outcome: "unknown",
      }),
    );

    await lifecycle.refreshEffectiveIdentity("main");

    expect(warnings).toEqual([
      expect.stringContaining("Reconnect in Settings → Profile → GitHub accounts"),
    ]);
  });

  it("warns once for a refresh claim that stays unresolved across maintenance passes", async () => {
    const configured = identity(OLD_PROFILE, { oauth: true, author: true });
    currentConfig = configForScope("system", configured);
    await writeGitHubOAuthRecord(
      oauthRecord(OLD_PROFILE, {
        refreshClaim: "6f1a4f2c-2f3e-4a5b-8c7d-9e0f1a2b3c4d",
        refreshFailure: "failed",
      }),
    );
    const lifecycle = createLifecycle();

    await lifecycle.maintain();
    await lifecycle.maintain();

    expect(mocks.refreshToken).not.toHaveBeenCalled();
    expect(warnings).toEqual([
      expect.stringContaining("Reconnect in Settings → Profile → GitHub accounts"),
    ]);
  });

  it("warns and stays retryable when a refresh failure is provably safe to retry", async () => {
    const configured = identity(OLD_PROFILE, { oauth: true, author: true });
    currentConfig = configForScope("system", configured);
    await writeGitHubOAuthRecord(oauthRecord(OLD_PROFILE));
    const lifecycle = createLifecycle();
    mocks.refreshToken.mockRejectedValueOnce(
      createOAuthRefreshError("GitHub OAuth token refresh failed", {
        version: 1,
        phase: "before-dispatch",
        outcome: "not-attempted",
        recovery: { kind: "later", evidence: "dispatch-not-started" },
      }),
    );

    await lifecycle.refreshEffectiveIdentity("main");
    expect(warnings).toEqual([expect.stringContaining("will retry")]);
    await expectStoredOAuth(OLD_PROFILE, { refreshFailure: "failed" });
    const retryable = await inspectGitHubOAuthRecord(OLD_PROFILE);
    if (retryable.state !== "valid") {
      throw new Error("expected a valid OAuth record after a safe refresh failure");
    }
    expect(retryable.record.refreshClaim).toBeUndefined();

    mocks.refreshToken.mockResolvedValueOnce({ status: "refreshed", tokens: TOKENS });
    await lifecycle.refreshEffectiveIdentity("main");
    expect(mocks.refreshToken).toHaveBeenCalledTimes(2);
  });

  it("warns once when a failed attempt and the next maintenance pass see the same claim", async () => {
    const configured = identity(OLD_PROFILE, { oauth: true, author: true });
    currentConfig = configForScope("system", configured);
    await writeGitHubOAuthRecord(oauthRecord(OLD_PROFILE));
    const lifecycle = createLifecycle();
    mocks.refreshToken.mockRejectedValueOnce(
      createOAuthRefreshError("GitHub OAuth token refresh failed", {
        version: 1,
        phase: "token-response",
        outcome: "unknown",
      }),
    );

    await lifecycle.refreshEffectiveIdentity("main");
    expect(warnings).toEqual([
      expect.stringContaining("Reconnect in Settings → Profile → GitHub accounts"),
    ]);

    await lifecycle.maintain();
    await lifecycle.maintain();

    expect(mocks.refreshToken).toHaveBeenCalledTimes(1);
    expect(warnings).toEqual([
      expect.stringContaining("Reconnect in Settings → Profile → GitHub accounts"),
    ]);
  });

  it("warns when a restart finds an unresolved claim whose refresh grant has expired", async () => {
    const configured = identity(OLD_PROFILE, { oauth: true, author: true });
    currentConfig = configForScope("system", configured);
    await writeGitHubOAuthRecord(
      oauthRecord(OLD_PROFILE, {
        refreshClaim: "6f1a4f2c-2f3e-4a5b-8c7d-9e0f1a2b3c4d",
        createdAtMs: NOW - 300_000,
        accessExpiresAtMs: NOW - 120_000,
        refreshExpiresAtMs: NOW - 60_000,
      }),
    );
    const lifecycle = createLifecycle();

    await lifecycle.maintain();

    expect(mocks.refreshToken).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("unresolved claim and its grant has expired");
    expect(warnings[0]).toContain("automatic retry stays disabled");
    expect(warnings[0]).toContain("Reconnect in Settings → Profile → GitHub accounts");
  });

  it("warns with the re-auth path when GitHub rejects the refresh grant", async () => {
    const configured = identity(OLD_PROFILE, { oauth: true, author: true });
    currentConfig = configForScope("system", configured);
    await writeGitHubOAuthRecord(oauthRecord(OLD_PROFILE));
    const lifecycle = createLifecycle();
    mocks.refreshToken.mockResolvedValueOnce({ status: "error", code: "bad_refresh_token" });

    await lifecycle.refreshEffectiveIdentity("main");

    await expectStoredOAuth(OLD_PROFILE, { refreshFailure: "expired" });
    expect(warnings).toEqual([
      expect.stringContaining("Reconnect in Settings → Profile → GitHub accounts"),
    ]);
  });

  it("preserves an accepted rotation without publishing a superseded profile after config changes", async () => {
    const { lifecycle } = await refreshFixture();
    const { upstream, waitFor } = holdTokenExchange<RefreshedTokens>(mocks.refreshToken);

    const refresh = lifecycle.refreshEffectiveIdentity("main");
    await waitFor(refresh);
    expect(mocks.refreshToken).toHaveBeenCalledOnce();
    setSelectedIdentity("system", "main", identity(OTHER_PROFILE, { oauth: true }));
    upstream.resolve({ status: "refreshed", tokens: TOKENS });
    await refresh;

    expect(selectedIdentity("system")).toMatchObject({ profileId: OTHER_PROFILE });
    expect(mocks.refreshProfile).toHaveBeenCalledWith(
      expect.objectContaining({ profileDir: expect.stringContaining(OLD_PROFILE) }),
    );
    expect(refreshedTokens).toEqual([]);
    await expectStoredOAuth(OLD_PROFILE, {
      refreshToken: TOKENS.refreshToken,
      pendingRefresh: true,
    });
  });

  it("rejects a refreshed credential for a different durable account", async () => {
    const { configured, lifecycle } = await refreshFixture();
    mocks.refreshProfile.mockRejectedValue(
      new GitHubAccountMismatchError("GitHub OAuth refresh returned a different account."),
    );

    await lifecycle.refreshEffectiveIdentity("main");

    expect(selectedIdentity("system")).toEqual(configured);
    await expectStoredOAuth(OLD_PROFILE, {
      accountId: ACCOUNT.accountId,
      login: ACCOUNT.login,
      refreshFailure: "expired",
    });
  });

  it("retries the first durable write from lifecycle-owned memory", async () => {
    const { lifecycle } = await refreshFixture();
    let failed = false;
    mocks.writeOAuthRecord.mockImplementation((write, record, expected) => {
      if (record.pendingRefresh && !failed) {
        failed = true;
        throw new Error("SQLite temporarily unavailable");
      }
      return write(record, expected);
    });

    await lifecycle.refreshEffectiveIdentity("main");
    expect(mocks.refreshProfile).not.toHaveBeenCalled();
    await expectStoredOAuth(OLD_PROFILE, { refreshToken: "refresh-token-current" });

    await lifecycle.maintain();

    expect(mocks.refreshToken).toHaveBeenCalledOnce();
    expect(mocks.refreshProfile).toHaveBeenCalledOnce();
    await expectStoredOAuth(OLD_PROFILE, { refreshToken: TOKENS.refreshToken });
  });

  it.each(["profile replacement", "final metadata write"] as const)(
    "recovers a durable pending refresh after %s fails",
    async (failure) => {
      const { configured, lifecycle } = await refreshFixture();
      if (failure === "profile replacement") {
        mocks.refreshProfile.mockRejectedValueOnce(new Error("disk temporarily unavailable"));
      } else {
        let failed = false;
        mocks.writeOAuthRecord.mockImplementation((write, record, expected) => {
          if (record.refreshToken === TOKENS.refreshToken && !record.pendingRefresh && !failed) {
            failed = true;
            throw new Error("final metadata write failed");
          }
          return write(record, expected);
        });
      }
      await lifecycle.refreshEffectiveIdentity("main");
      await expectStoredOAuth(OLD_PROFILE, {
        pendingRefresh: true,
        refreshToken: TOKENS.refreshToken,
      });
      await lifecycle.maintain();
      expect(mocks.refreshToken).toHaveBeenCalledTimes(2);
      if (failure === "profile replacement") {
        expect(mocks.refreshProfile).toHaveBeenCalledTimes(2);
        expect(selectedIdentity("system")).toEqual(configured);
      }
      expect(await inspectGitHubOAuthRecord(OLD_PROFILE)).toEqual({
        state: "valid",
        record: expect.not.objectContaining({ pendingRefresh: expect.anything() }),
      });
    },
  );

  it("drains a non-idempotent refresh before shutdown completes", async () => {
    const { configured, lifecycle } = await refreshFixture();
    const { upstream, waitFor } = holdTokenExchange<RefreshedTokens>(mocks.refreshToken);
    const uninstall = installActiveGitHubOAuthLifecycle(lifecycle);

    const refresh = requestCurrentGitHubOAuthRefresh("main");
    const joined = requestCurrentGitHubOAuthRefresh("main");
    await waitFor(refresh);
    expect(mocks.refreshToken).toHaveBeenCalledOnce();
    let stopped = false;
    const stop = lifecycle.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    upstream.resolve({ status: "refreshed", tokens: TOKENS });
    await Promise.all([refresh, joined, stop]);

    expect(stopped).toBe(true);
    expect(mocks.clearVerificationCache).toHaveBeenCalledOnce();
    expect(mocks.refreshProfile).toHaveBeenCalledOnce();
    expect(mocks.refreshProfile).toHaveBeenCalledWith({
      profileDir: expect.stringContaining(OLD_PROFILE),
      token: TOKENS.accessToken,
      expectedAccountId: ACCOUNT.accountId,
      assertCurrent: expect.any(Function),
    });
    expect(selectedIdentity("system")).toEqual(configured);
    expect(mocks.updateConfig).not.toHaveBeenCalled();
    expect(mocks.createProfileId).not.toHaveBeenCalled();
    expect(refreshedTokens).toEqual([TOKENS.accessToken]);
    await expectStoredOAuth(OLD_PROFILE, { refreshToken: TOKENS.refreshToken });
    uninstall();
    await requestCurrentGitHubOAuthRefresh("main");
    expect(mocks.refreshToken).toHaveBeenCalledOnce();
  });

  it("cleans expired device state, orphan OAuth metadata, and corrupt hidden records", async () => {
    currentConfig = configForScope("system");
    const expiredRequestId = `github-device-${"a".repeat(32)}`;
    await writeGitHubDeviceAuthorizationRecord({
      version: 1,
      requestId: expiredRequestId,
      deviceCode: DEVICE_CODE,
      userCode: "ABCD-EFGH",
      verificationUri: "https://github.com/login/device",
      createdAtMs: NOW - 10_000,
      expiresAtMs: NOW - 1,
      pollIntervalMs: 5_000,
      nextPollAtMs: NOW - 5_000,
      agentId: "main",
      scope: "system",
      expectedIdentity: null,
    });
    await writeGitHubOAuthRecord(oauthRecord(OLD_PROFILE));
    await writeHiddenGitHubSecretRecord({
      name: `github-oauth-${"4".repeat(32)}`,
      value: "corrupt",
    });
    const lifecycle = createLifecycle();

    await lifecycle.maintain();

    expect(await listGitHubDeviceAuthorizationRecords()).toEqual([]);
    expect(await listGitHubAuthorizationRecords()).toEqual({ deviceRecords: [], oauthRecords: [] });
  });
});
