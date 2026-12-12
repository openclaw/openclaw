import "./external-auth.test-support.js";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it as baseIt, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import {
  createOAuthRefreshCredential as createCredential,
  oauthRefreshReplacementCases,
  oauthRefreshFailureFallbackCases,
  dpopCredential,
} from "./credential-fixtures.test-support.js";
import { inlineAuthProfileCredentialSchema } from "./credential-schema.js";
import * as externalCliSync from "./external-cli-sync.js";
import { createOAuthManager } from "./oauth-manager.js";
import { mockOAuthProviderOperations } from "./oauth-native-provider.test-support.js";
import { withOAuthProfileLock } from "./oauth-profile-lock.js";
import { OAuthManagerRefreshError } from "./oauth-refresh-failure.js";
import { refreshSerializedOAuthCredential } from "./oauth-refresh-fence.js";
import {
  createFailedOAuthRefreshFence,
  createOAuthRefreshFence,
  isPendingOAuthRefreshFence,
} from "./oauth-refresh-marker.js";
import { loadPersistedAuthProfileStore } from "./persisted.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./runtime-snapshots.js";
import * as authProfileStoreRuntime from "./store-runtime.js";
import type { OAuthCredential } from "./types.js";
import { persistAuthProfileBatch } from "./upsert-with-lock.js";

const { testing: externalAuthTesting } = await import("./external-auth.test-support.js");

const { ensureAuthProfileStoreWithoutExternalProfiles, saveAuthProfileStore } =
  authProfileStoreRuntime;

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let settleManagerWork: (() => Promise<void>) | undefined;

type RefreshResult = { apiKey: string; credential: OAuthCredential };
type Refresh = (credential: OAuthCredential) => Promise<RefreshResult | null>;

const it = baseIt.extend<{ agentDir: string }>({
  agentDir: async ({ task }, use) => {
    await withOAuthTempRoot(`oauth-manager-${task.id}-`, async (root) => {
      const agentDir = path.join(root, "agents", "main", "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await use(agentDir);
    });
  },
});

function deferredRefresh(beforeRefresh: () => void = () => {}) {
  const started = createDeferredCore();
  const release = createDeferredCore<RefreshResult>();
  const refresh = vi.fn(() => {
    beforeRefresh();
    started.resolve();
    return release.promise;
  });
  return { started: started.promise, release: release.resolve, refresh };
}

function oauth(access: string, refresh: string, overrides: Partial<OAuthCredential> = {}) {
  return createCredential({ access, refresh, ...overrides });
}

function expiredCredential(accountId = "acct-123") {
  return oauth("expired-access", "expired-refresh", { expires: 1, accountId });
}

function refreshed(access: string, refresh: string, identity: Partial<OAuthCredential> = {}) {
  return {
    apiKey: access,
    credential: oauth(access, refresh, {
      expires: Date.now() + 600_000,
      ...identity,
    }),
  };
}

function serializedStore(
  credential: OAuthCredential,
  timeoutMs = 1_000,
  beforeWrite: (next: string) => void = () => {},
) {
  const profileId = "openai:default";
  let persisted = JSON.stringify({ [profileId]: credential });
  let lockDepth = 0;
  const backend = {
    withLock<T>(fn: (current: string | undefined) => { result: T; next?: string }): T {
      expect(lockDepth).toBe(0);
      lockDepth++;
      try {
        const update = fn(persisted);
        if (update.next !== undefined) {
          beforeWrite(update.next);
          persisted = update.next;
        }
        return update.result;
      } finally {
        lockDepth--;
      }
    },
  };
  return {
    backend,
    get lockDepth() {
      return lockDepth;
    },
    read: () => JSON.parse(persisted)[profileId] as OAuthCredential,
    write: (value: OAuthCredential) => {
      persisted = JSON.stringify({ [profileId]: value });
    },
    run: (refresh: Refresh) =>
      refreshSerializedOAuthCredential({
        backend,
        provider: "openai",
        profileId,
        label: "test serialized refresh",
        timeoutMs,
        parse: (current) => JSON.parse(current ?? "{}") as Record<string, OAuthCredential>,
        serialize: JSON.stringify,
        readCredential: (data) => data[profileId],
        writeCredential: (data, value) => ({ ...data, [profileId]: value }),
        canRefresh: async () => true,
        refresh,
        resolve: async (value) => ({ apiKey: value.access, credential: value }),
        commit: () => {},
      }),
  };
}

async function withOAuthTempRoot(
  prefix: string,
  run: (tempRoot: string) => Promise<void>,
): Promise<void> {
  const tempRoot = tempDirs.make(prefix);
  await withEnvAsync({ OPENCLAW_STATE_DIR: tempRoot }, async () => await run(tempRoot));
}

function saveCredential(profileId: string, credential: OAuthCredential, agentDir?: string) {
  saveAuthProfileStore({ version: 1, profiles: { [profileId]: credential } }, agentDir, {
    filterExternalAuthProfiles: false,
  });
}

function resolve(
  manager: ReturnType<typeof createOAuthManager>,
  profileId: string,
  credential: OAuthCredential,
  agentDir?: string,
  options: Partial<Parameters<typeof manager.resolveOAuthAccess>[0]> = {},
) {
  return manager.resolveOAuthAccess({
    store: options.store ?? ensureAuthProfileStoreWithoutExternalProfiles(agentDir),
    profileId,
    credential,
    agentDir,
    ...options,
  });
}

afterEach(async () => {
  await settleManagerWork?.();
  settleManagerWork = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  externalAuthTesting.resetResolveExternalAuthProfilesForTest();
  clearRuntimeAuthProfileStoreSnapshots();
  for (const stateDir of tempDirs.dirs) {
    await cleanupSessionStateForTest({ stateDir });
  }
});

describe("OAuth refresh generation fence", () => {
  it("persists and refresh-merges a device-bound grant through durable settlement", async ({
    agentDir,
  }) => {
    const profileId = "openai:default";
    const refreshExpiresAt = Date.now() + 3_600_000;
    const original = expiredCredential();
    original.dpop = dpopCredential;
    original.refreshExpiresAt = refreshExpiresAt;
    saveCredential(profileId, original, agentDir);
    const reloaded = loadPersistedAuthProfileStore(agentDir)?.profiles[profileId];
    expect(reloaded).toEqual(original);
    const refreshCredential = vi.fn(async (credential: OAuthCredential) => {
      expect(credential.dpop).toEqual(dpopCredential);
      expect(credential.refreshExpiresAt).toBe(refreshExpiresAt);
      return {
        access: "rotated-access",
        refresh: "rotated-refresh",
        expires: Date.now() + 600_000,
        dpop: { ...dpopCredential, nonce: "rotated-nonce" },
        refreshExpiresAt: refreshExpiresAt + 600_000,
      };
    });
    mockOAuthProviderOperations({ refreshCredential });
    await expect(
      resolve(createOAuthManager(), profileId, original, agentDir),
    ).resolves.toMatchObject({
      apiKey: "rotated-access",
    });
    expect(loadPersistedAuthProfileStore(agentDir)?.profiles[profileId]).toMatchObject({
      access: "rotated-access",
      refresh: "rotated-refresh",
      dpop: { jwk: dpopCredential.jwk, nonce: "rotated-nonce" },
      refreshExpiresAt: refreshExpiresAt + 600_000,
    });
  });

  it("does not refresh an expired grant through serialized auth storage", async () => {
    const original = oauth("expired-access", "expired-refresh", {
      expires: 1,
      refreshExpiresAt: 1,
    });
    const persisted = serializedStore(original);
    const refresh = vi.fn<Refresh>();
    await expect(persisted.run(refresh)).resolves.toBeNull();
    expect(refresh).not.toHaveBeenCalled();
    expect(persisted.read()).toEqual(original);
  });

  it("keeps serialized provider I/O outside locks and settles after observer timeout", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const expired = expiredCredential();
    const storage = serializedStore(expired, 100);
    const run = storage.run;
    const { started, release, refresh } = deferredRefresh(() => expect(storage.lockDepth).toBe(0));

    const work = new AsyncWorkScope();
    const first = work.run(() => run(refresh));
    await started;
    expect(storage.read().access).toMatch(
      /^openclaw-oauth-refresh-fence:v1:[a-f0-9]{32}:access:[a-f0-9]{64}$/,
    );
    const firstTimedOut = expect(first).rejects.toThrow("exceeded hard timeout (100ms)");
    await vi.advanceTimersByTimeAsync(100);
    await firstTimedOut;
    const drained = vi.fn();
    const drain = work.drain().then(drained);
    await vi.advanceTimersByTimeAsync(0);
    const drainedBeforeSettlement = drained.mock.calls.length;
    const peerRefresh = vi.fn(async () => null);
    const peer = run(peerRefresh);

    release(
      refreshed("serialized-rotated-access", "serialized-rotated-refresh", {
        accountId: "acct-123",
      }),
    );
    await drain;
    // A peer may have read the fence before rotation; drive its poll, not microtask ordering.
    await vi.advanceTimersByTimeAsync(25);
    await expect(peer).resolves.toMatchObject({ apiKey: "serialized-rotated-access" });
    expect(drainedBeforeSettlement).toBe(0);
    expect(refresh).toHaveBeenCalledOnce();
    expect(peerRefresh).not.toHaveBeenCalled();
    expect(storage.read()).toMatchObject({
      access: "serialized-rotated-access",
      refresh: "serialized-rotated-refresh",
    });
  });

  it("rejects a different-account replacement for serialized owner and observer settlement", async () => {
    const expired = expiredCredential("acct-a");
    const storage = serializedStore(expired);
    const run = storage.run;
    const { started, release, refresh } = deferredRefresh();

    const owner = run(refresh);
    await started;
    const peerRefresh = vi.fn(async () => null);
    const observer = run(peerRefresh);
    storage.write(
      refreshed("account-b-access", "account-b-refresh", { accountId: "acct-b" }).credential,
    );

    await expect(observer).resolves.toBeNull();
    release(refreshed("rotated-a-access", "rotated-a-refresh", { accountId: "acct-a" }));
    await expect(owner).rejects.toThrow("owner changed");
    expect(refresh).toHaveBeenCalledOnce();
    expect(peerRefresh).not.toHaveBeenCalled();
    expect(storage.read()).toMatchObject({
      access: "account-b-access",
      refresh: "account-b-refresh",
      accountId: "acct-b",
    });
  });

  it("terminally fences invalid serialized provider outcomes", async () => {
    const expired = expiredCredential("acct-a");
    const storage = serializedStore(expired);
    const run = storage.run;

    await expect(
      run(async () => refreshed("account-b-access", "account-b-refresh", { accountId: "acct-b" })),
    ).rejects.toThrow("different OAuth account");

    let stored = storage.read();
    expect(stored).toMatchObject({
      type: "oauth",
      provider: "openai",
      accountId: "acct-a",
      expires: 1,
    });
    expect(stored.access).toContain(":failed:access:");
    expect(JSON.stringify(stored)).not.toContain("account-b-access");

    for (const providerRejection of [{ reason: "invalid_grant", status: 401 }, undefined]) {
      storage.write(expired);
      // oxlint-disable-next-line prefer-promise-reject-errors -- providers can reject with unknown non-Error values.
      const failure = await run(() => Promise.reject(providerRejection)).catch(
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect(failure).toMatchObject({ message: "OAuth refresh failed", cause: providerRejection });
      if (providerRejection) {
        expect(failure).toMatchObject(providerRejection);
      }
      stored = storage.read();
      expect(isPendingOAuthRefreshFence(stored)).toBe(false);
      expect(stored.access).toContain(":failed:access:");
    }
  });

  it.each([{ outcome: "throw" as const }, { outcome: "null" as const }])(
    "surfaces one failed serialized terminal write after a $outcome refresh",
    async ({ outcome }) => {
      const expired = expiredCredential();
      let terminalAttempts = 0;
      const terminalError = new Error("failed to persist serialized terminal fence");
      const storage = serializedStore(expired, 1_000, (next) => {
        if (next.includes(":failed:access:")) {
          terminalAttempts++;
          throw terminalError;
        }
      });
      const initiatingError = new Error("provider refresh failed");
      const run = storage.run(async () => {
        if (outcome === "throw") {
          throw initiatingError;
        }
        return null;
      });

      if (outcome === "throw") {
        await expect(run).rejects.toSatisfy((caught: unknown) => {
          expect(caught).toBeInstanceOf(AggregateError);
          const aggregate = caught as AggregateError;
          expect(aggregate.errors).toEqual([initiatingError, terminalError]);
          expect(aggregate.cause).toBe(initiatingError);
          return true;
        });
      } else {
        await expect(run).rejects.toBe(terminalError);
      }
      expect(terminalAttempts).toBe(1);
      expect(storage.lockDepth).toBe(0);
      expect(storage.backend.withLock(() => ({ result: "reacquired" }))).toBe("reacquired");
    },
  );

  it("surfaces one failed manager terminal write after a null refresh", async ({ agentDir }) => {
    const profileId = "openai:oauth";
    const expired = expiredCredential();
    saveCredential(profileId, expired, agentDir);
    const originalUpdate = authProfileStoreRuntime.updateAuthProfileStoreWithLock;
    let terminalAttempts = 0;
    vi.spyOn(authProfileStoreRuntime, "updateAuthProfileStoreWithLock").mockImplementation(
      async (params) => {
        const current = ensureAuthProfileStoreWithoutExternalProfiles(agentDir).profiles[profileId];
        if (current?.type === "oauth" && isPendingOAuthRefreshFence(current)) {
          terminalAttempts += 1;
          return null;
        }
        return await originalUpdate(params);
      },
    );
    mockOAuthProviderOperations({});
    const manager = createOAuthManager();

    const caught = await resolve(manager, profileId, expired, agentDir).catch(
      (error: unknown) => error,
    );
    expect(caught).toBeInstanceOf(OAuthManagerRefreshError);
    expect(caught).toMatchObject({
      message: expect.stringContaining("terminal OAuth refresh fence"),
    });
    expect(terminalAttempts).toBe(1);
    await expect(
      withOAuthProfileLock({ provider: "openai", profileId }, async () => "reacquired"),
    ).resolves.toBe("reacquired");
  });

  it.each(oauthRefreshReplacementCases())("settles owner and observer for $kind", async (row) => {
    const { identity, replacementIdentity, sameIdentity, coldObserver } = row;
    await withOAuthTempRoot("openclaw-oauth-account-replacement-", async () => {
      const profileId = "openai:default";
      const original = createCredential({
        access: "account-a-access",
        refresh: "account-a-refresh",
        expires: 1,
        idToken: "claimed-id-token",
        oauthRef: {
          source: "openclaw-credentials",
          provider: "openai-codex",
          id: "0123456789abcdef0123456789abcdef",
        },
        email: "user@example.test",
        displayName: "Example User",
        chatgptPlanType: "plus",
        ...identity,
      });
      saveAuthProfileStore({ version: 1, profiles: { [profileId]: original } });

      const refreshFinished = createDeferredCore();
      const refreshStarted = createDeferredCore();
      const refreshCredential = vi.fn(async () => {
        refreshStarted.resolve();
        await refreshFinished.promise;
        return refreshed("rotated-a-access", "rotated-a-refresh", identity).credential;
      });
      mockOAuthProviderOperations({ refreshCredential });
      const work = new AsyncWorkScope();
      settleManagerWork = async () => {
        refreshFinished.resolve();
        await work.drain();
      };
      let watchObserverReads = false;
      const observerReadFence = createDeferredCore();
      const originalLoad = authProfileStoreRuntime.loadAuthProfileStoreWithoutExternalProfilesAsync;
      const loadSpy = vi
        .spyOn(authProfileStoreRuntime, "loadAuthProfileStoreWithoutExternalProfilesAsync")
        .mockImplementation(async (...args: Parameters<typeof originalLoad>) => {
          const store = await originalLoad(...args);
          const credential = store.profiles[profileId];
          if (
            watchObserverReads &&
            credential?.type === "oauth" &&
            isPendingOAuthRefreshFence(credential)
          ) {
            observerReadFence.resolve();
          }
          return store;
        });

      const owner = work.track(() => resolve(createOAuthManager(), profileId, original));
      await refreshStarted.promise;
      const fenced = ensureAuthProfileStoreWithoutExternalProfiles().profiles[profileId];
      expect(fenced).toMatchObject({
        type: "oauth",
        provider: "openai",
        expires: 1,
        email: original.email,
        displayName: original.displayName,
        chatgptPlanType: original.chatgptPlanType,
      });
      if (fenced?.type !== "oauth") {
        throw new Error("expected fenced OAuth credential");
      }
      expect(fenced.access).toMatch(
        /^openclaw-oauth-refresh-fence:v1:[a-f0-9]{32}:access:[a-f0-9]{64}$/,
      );
      expect(fenced.refresh).toMatch(
        /^openclaw-oauth-refresh-fence:v1:[a-f0-9]{32}:refresh:[a-f0-9]{64}$/,
      );
      expect(fenced.idToken).toBeUndefined();
      expect(fenced.oauthRef).toBeUndefined();
      for (const secret of [original.access, original.refresh, original.idToken]) {
        expect(JSON.stringify(fenced)).not.toContain(secret);
      }
      expect(inlineAuthProfileCredentialSchema.parse(fenced)).toEqual(fenced);
      const observerEntered = createDeferredCore();
      watchObserverReads = true;
      const observerStore = ensureAuthProfileStoreWithoutExternalProfiles(undefined);
      const observerCredential = coldObserver ? observerStore.profiles[profileId] : original;
      if (observerCredential?.type !== "oauth") {
        throw new Error("Expected observer OAuth credential");
      }
      if (coldObserver) {
        expect(isPendingOAuthRefreshFence(observerCredential)).toBe(true);
      }
      vi.spyOn(externalCliSync, "readExternalCliBootstrapCredential").mockImplementation(() => {
        observerEntered.resolve();
        return null;
      });
      const observer = work.track(() =>
        resolve(createOAuthManager(), profileId, observerCredential, undefined, {
          store: observerStore,
        }),
      );
      await observerEntered.promise;
      await observerReadFence.promise;
      watchObserverReads = false;
      await persistAuthProfileBatch({
        profiles: [
          {
            profileId,
            credential: refreshed("account-b-access", "account-b-refresh", replacementIdentity)
              .credential,
          },
        ],
        resetFailureState: true,
        allowOAuthGenerationReplacement: true,
      });

      if (sameIdentity) {
        await expect(observer).resolves.toMatchObject({ apiKey: "account-b-access" });
      } else {
        await expect(observer).resolves.toBeNull();
      }
      refreshFinished.resolve();
      if (sameIdentity) {
        await expect(owner).resolves.toMatchObject({ apiKey: "account-b-access" });
      } else {
        await expect(owner).rejects.toThrow("OAuth token refresh failed");
      }
      expect(refreshCredential).toHaveBeenCalledOnce();
      expect(loadPersistedAuthProfileStore(undefined)?.profiles[profileId]).toMatchObject({
        access: "account-b-access",
        refresh: "account-b-refresh",
        ...replacementIdentity,
      });
      loadSpy.mockRestore();
    });
  });

  it.for(["unsupported", "terminal", "expired-grant"] as const)(
    "preserves a %s credential without provider I/O",
    async (kind, { agentDir }) => {
      const profileId = kind === "unsupported" ? "unowned:default" : "openai:default";
      const expired = oauth("claimed-access", "claimed-refresh", {
        provider: kind === "unsupported" ? "unowned" : "openai",
        expires: 1,
        accountId: "acct-123",
        ...(kind === "expired-grant" ? { refreshExpiresAt: 1 } : {}),
      });
      const credential =
        kind === "terminal"
          ? createFailedOAuthRefreshFence(
              createOAuthRefreshFence({ profileId, credential: expired }),
            )
          : expired;
      saveCredential(profileId, credential, agentDir);
      if (kind === "terminal") {
        vi.spyOn(externalCliSync, "readExternalCliBootstrapCredential").mockReturnValue(
          refreshed("recovered-access", "recovered-refresh", { accountId: "acct-123" }).credential,
        );
      }
      const refreshCredential = vi.fn(async () => null);
      mockOAuthProviderOperations({
        ...(kind === "unsupported" ? { canRefreshCredential: async () => false } : {}),
        refreshCredential,
      });
      const manager = createOAuthManager();

      await expect(resolve(manager, profileId, credential, agentDir)).resolves.toBeNull();
      expect(refreshCredential).not.toHaveBeenCalled();
      expect(ensureAuthProfileStoreWithoutExternalProfiles(agentDir).profiles[profileId]).toEqual(
        credential,
      );
    },
  );

  it("rejects a late settlement after an identity-less generation is restored and reclaimed", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const firstCredential = oauth("first-access", "stable-refresh", { expires: 1 });
    const storage = serializedStore(firstCredential, 10);
    const run = storage.run;
    const pending = deferredRefresh();
    const first = run(pending.refresh);
    const firstTimedOut = expect(first).rejects.toThrow("exceeded hard timeout (10ms)");
    await vi.advanceTimersByTimeAsync(10);
    await firstTimedOut;

    storage.write(firstCredential);
    await expect(
      run(async () => refreshed("second-rotated-access", "second-rotated-refresh")),
    ).resolves.toMatchObject({ apiKey: "second-rotated-access" });

    pending.release(refreshed("late-first-access", "late-first-refresh"));
    await new Promise<void>((settle) => {
      setImmediate(settle);
    });
    expect(storage.read()).toMatchObject({
      access: "second-rotated-access",
      refresh: "second-rotated-refresh",
    });
  });

  it.for(
    oauthRefreshFailureFallbackCases().filter(({ buildError }) => typeof buildError === "string"),
  )("$name after a forced refresh failure", async ({ candidate, buildError }, { agentDir }) => {
    const profileId = "openai:oauth";
    const supplied = oauth("failed-access", "failed-refresh", { accountId: "acct-123" });
    saveCredential(profileId, supplied, agentDir);
    mockOAuthProviderOperations({
      buildApiKey: async (_provider, credential) => {
        if (credential.access === candidate.access) {
          throw new Error(buildError);
        }
        return credential.access;
      },
      refreshCredential: async () => {
        // The provider result is fresh at publication, not at table collection.
        saveCredential(
          profileId,
          createCredential({ ...candidate, expires: Date.now() + 600_000 }),
          agentDir,
        );
        throw new Error("forced refresh failed");
      },
    });
    const manager = createOAuthManager();
    const resolution = resolve(manager, profileId, supplied, agentDir, { forceRefresh: true });

    await expect(resolution).rejects.toSatisfy((caught: unknown) => {
      expect(caught).toBeInstanceOf(OAuthManagerRefreshError);
      const error = caught as OAuthManagerRefreshError;
      expect(error.message).toContain("forced refresh failed");
      expect(error.cause).toBeInstanceOf(AggregateError);
      expect((error.cause as AggregateError).errors.map(formatErrorMessage)).toEqual([
        "forced refresh failed",
        buildError,
      ]);
      return true;
    });
  });

  it.for([
    { name: "access changed", change: "access", expectedCalls: 0 },
    { name: "only expiry changed", change: "expires", expectedCalls: 1 },
  ] as const)(
    "checks authoritative $name before forced provider I/O",
    async ({ change, expectedCalls }, { agentDir }) => {
      const profileId = "openai:oauth";
      const supplied = oauth("supplied-access", "supplied-refresh", {
        expires: Date.now() + 600_000,
        accountId: "acct-123",
      });
      const live = createCredential({
        ...supplied,
        ...(change === "access" ? { access: "live-access" } : {}),
        ...(change === "expires" ? { expires: supplied.expires + 600_000 } : {}),
      });
      const staleStore = { version: 1 as const, profiles: { [profileId]: supplied } };
      saveCredential(profileId, live, agentDir);
      const refreshCredential = vi.fn(async (credential: OAuthCredential) => {
        expect(credential).toEqual(live);
        return createCredential({
          ...credential,
          access: "provider-rotated-access",
          refresh: "provider-rotated-refresh",
          expires: Date.now() + 600_000,
        });
      });
      mockOAuthProviderOperations({ refreshCredential });
      const manager = createOAuthManager();

      await expect(
        resolve(manager, profileId, supplied, agentDir, {
          store: staleStore,
          forceRefresh: true,
        }),
      ).resolves.toMatchObject({
        apiKey: expectedCalls === 0 ? "live-access" : "provider-rotated-access",
      });
      expect(refreshCredential).toHaveBeenCalledTimes(expectedCalls);
    },
  );
});
