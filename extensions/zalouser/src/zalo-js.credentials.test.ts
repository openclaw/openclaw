import { access, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import type {
  OpenAsyncKeyedStoreOptions,
  OpenKeyedStoreOptions,
  PluginStateActionAuthority,
  PluginStateKeyedStore,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  createPluginStateKeyedStoreV2ForTests,
  createPluginStateSyncKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  createPluginRecord,
  createPluginRegistry,
  createPluginRuntimeMock,
  disposePluginRegistryInstances,
  createPluginSetupWizardConfigure,
  createTestWizardPrompter,
  runSetupWizardConfigure,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { openNodeSqliteDatabase } from "openclaw/plugin-sdk/sqlite-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { useAutoCleanupTempDirTracker, withEnvAsync } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { API, LoginQRCallbackEvent } from "./zca-client.js";
import { LoginQRCallbackEventType } from "./zca-constants.js";

const createZaloMock = vi.hoisted(() => vi.fn());
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;

vi.mock("./zca-client.js", () => ({
  createZalo: createZaloMock,
}));
vi.mock("./qr-temp-file.js", () => ({ writeQrDataUrlToTempFile: async () => undefined }));

import setupEntry from "../setup-entry.js";
import { zalouserPlugin } from "./channel.js";
import { zalouserSetupPlugin } from "./channel.setup.js";
import { getZalouserRuntime, setZalouserRuntime } from "./runtime.js";
import { getZaloSessionState } from "./session-runtime.js";
import {
  clearStoredZaloCredentials,
  isZaloCredentialRevocation,
  loadStoredZaloCredentials,
  refreshStoredZaloCredentials,
  resolveLegacyZalouserCredentialsPath,
  saveStoredZaloCredentials,
  type StoredZaloCredentials,
} from "./session-state.js";
import {
  checkZaloAuthenticated,
  getZaloUserInfo,
  listZaloFriends,
  logoutZaloProfile,
  sendZaloLink,
  sendZaloReaction,
  startZaloQrLogin,
  waitForZaloQrLogin,
} from "./zalo-js.js";

async function readStoredCredentials(
  stateDir: string,
  profile: string,
): Promise<StoredZaloCredentials> {
  const stored = await loadStoredZaloCredentials(profile, { OPENCLAW_STATE_DIR: stateDir });
  if (!stored) {
    throw new Error("Expected stored Zalo credentials");
  }
  return stored;
}

async function seedStoredCredentials(
  stateDir: string,
  profile: string,
  credentials: Omit<StoredZaloCredentials, "profile">,
): Promise<void> {
  await saveStoredZaloCredentials(profile, credentials, { OPENCLAW_STATE_DIR: stateDir });
}

// Credential reads and writes leave the shared state database open under the temporary
// state dir, so it must be released before removal or Windows keeps the files locked and
// the removal fails with EBUSY.
async function removeCredentialStateDir(stateDir: string): Promise<void> {
  resetPluginStateStoreForTests();
  await rm(stateDir, { recursive: true, force: true });
}

function createMockApi(params: {
  imei: string;
  userAgent: string;
  language?: string;
  cookies: unknown[] | (() => unknown[]);
  getAllFriends?: API["getAllFriends"];
}): API {
  return {
    getContext: () => ({
      imei: params.imei,
      userAgent: params.userAgent,
      language: params.language,
    }),
    getCookie: () => ({
      toJSON: () => ({
        cookies: typeof params.cookies === "function" ? params.cookies() : params.cookies,
      }),
    }),
    fetchAccountInfo: async () => ({
      userId: "user-1",
      username: "user-1",
      displayName: "Zalo User",
      zaloName: "Zalo User",
      avatar: "",
    }),
    getAllFriends: params.getAllFriends ?? vi.fn(async () => []),
    listener: {
      on: vi.fn(),
      off: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    },
  } as unknown as API;
}

function mockQrLogin(api: API, cookie?: unknown[]) {
  createZaloMock.mockResolvedValueOnce({
    loginQR: async (_options: unknown, callback?: (event: LoginQRCallbackEvent) => unknown) => {
      callback?.({
        type: LoginQRCallbackEventType.QRCodeGenerated,
        data: { code: "qr-code", image: "data:image/png;base64,abc123" },
        actions: { saveToFile: vi.fn(async () => undefined), retry: vi.fn(), abort: vi.fn() },
      });
      if (cookie) {
        callback?.({
          type: LoginQRCallbackEventType.GotLoginInfo,
          data: { cookie, imei: "callback-imei", userAgent: "callback-user-agent" },
          actions: null,
        });
      }
      return api;
    },
  });
}

describe("zalouser credential persistence", () => {
  let beforeCredentialApply: (() => Promise<void>) | undefined;
  let beforeCredentialRevocation: (() => Promise<void>) | undefined;
  let beforeCredentialRegister: (() => Promise<void>) | undefined;
  let afterCredentialRegister: (() => void) | undefined;
  beforeEach(() => {
    resetPluginStateStoreForTests();
    const runtime = createPluginRuntimeMock();
    beforeCredentialApply = undefined;
    beforeCredentialRevocation = undefined;
    beforeCredentialRegister = undefined;
    afterCredentialRegister = undefined;
    runtime.state.openKeyedStoreV2 = <T>(
      options: OpenAsyncKeyedStoreOptions,
      authority: PluginStateActionAuthority = { assertCurrent: () => {} },
    ): PluginStateKeyedStore<T, 2> => {
      const store = createPluginStateKeyedStoreV2ForTests<T>("zalouser", options, authority);
      return {
        ...store,
        register: async (...args) => {
          await beforeCredentialRegister?.();
          await store.register(...args);
          afterCredentialRegister?.();
        },
        compareAndApply: async (...args) => {
          const intent = args[2];
          if (intent.action === "set" && isZaloCredentialRevocation(intent.value)) {
            await beforeCredentialRevocation?.();
          } else {
            await beforeCredentialApply?.();
          }
          return await store.compareAndApply(...args);
        },
      };
    };
    runtime.state.openSyncKeyedStore = <T>(options: OpenKeyedStoreOptions) =>
      createPluginStateSyncKeyedStoreForTests<T>("zalouser", options);
    setZalouserRuntime(runtime);
    createZaloMock.mockReset();
  });

  it("preserves credential refresh and logout on worker stores", async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-zalouser-credentials-"));
    const env = { OPENCLAW_STATE_DIR: stateDir };
    const profile = "revoked-refresh";
    const stored = {
      imei: "device",
      cookie: [{ key: "zpsid", value: "old", domain: "chat.zalo.me" }],
      userAgent: "agent",
      createdAt: "2026-04-01T00:00:00.000Z",
    };
    try {
      await saveStoredZaloCredentials(profile, stored, env);
      const refreshedCookie = [{ key: "zpsid", value: "refreshed", domain: "chat.zalo.me" }];
      await refreshStoredZaloCredentials(
        profile,
        { ...stored, cookie: refreshedCookie },
        () => true,
        env,
      );
      expect((await loadStoredZaloCredentials(profile, env))?.cookie).toEqual(refreshedCookie);
      await clearStoredZaloCredentials(profile, env);

      expect(
        await refreshStoredZaloCredentials(
          profile,
          { ...stored, cookie: [{ key: "zpsid", value: "late", domain: "chat.zalo.me" }] },
          () => true,
          env,
        ),
      ).toBeNull();
      expect(await loadStoredZaloCredentials(profile, env)).toBeNull();
    } finally {
      await removeCredentialStateDir(stateDir);
    }
  });

  it("keeps restoration on its original state directory while waiting for logout", async () => {
    const stateDir = tempDirs.make("openclaw-zalouser-credentials-");
    const otherStateDir = tempDirs.make("openclaw-zalouser-other-credentials-");
    const profile = "logout-state-root";
    const stored = {
      imei: "device",
      cookie: [{ key: "zpsid", value: "stored", domain: "chat.zalo.me" }],
      userAgent: "agent",
      createdAt: "2026-04-01T00:00:00.000Z",
    };
    await seedStoredCredentials(stateDir, profile, stored);
    await seedStoredCredentials(otherStateDir, profile, stored);
    createZaloMock.mockResolvedValue({
      login: async () =>
        createMockApi({ imei: stored.imei, userAgent: stored.userAgent, cookies: stored.cookie }),
    });
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    beforeCredentialRevocation = async () => {
      entered.resolve();
      await release.promise;
    };
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      const syncOpen = vi.spyOn(getZalouserRuntime().state, "openSyncKeyedStore");
      const logout = logoutZaloProfile(profile);
      await expect(
        Promise.race([entered.promise.then(() => "pending"), logout.then(() => "completed")]),
      ).resolves.toBe("pending");
      expect(syncOpen).not.toHaveBeenCalled();
      const restored = getZaloUserInfo(profile).then(
        () => "restored",
        () => "missing",
      );
      try {
        await withEnvAsync({ OPENCLAW_STATE_DIR: otherStateDir }, async () => {
          release.resolve();
          await logout;
          await expect(restored).resolves.toBe("missing");
        });
        expect(createZaloMock).not.toHaveBeenCalled();
        await expect(logout).resolves.toMatchObject({ cleared: true, loggedOut: true });
        expect(await loadStoredZaloCredentials(profile)).toBeNull();
      } finally {
        release.resolve();
        await Promise.all([logout, restored]);
        syncOpen.mockRestore();
      }
    });
  });

  it("does not persist a registered setup login after its host closes during the credential write", async () => {
    const stateDir = tempDirs.make("openclaw-zalouser-credentials-");
    const profile = "setup-closed";
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    let closed = false;
    const assertPersistentEffectCurrent = () => {
      if (closed) {
        throw new Error("setup host closed");
      }
    };
    beforeCredentialRegister = async () => {
      entered.resolve();
      await release.promise;
    };
    const api = createMockApi({
      imei: "device",
      userAgent: "agent",
      cookies: [{ key: "zpsid", value: "new", domain: "chat.zalo.me" }],
    });
    mockQrLogin(api);
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      const setup = runSetupWizardConfigure({
        configure: createPluginSetupWizardConfigure(zalouserSetupPlugin),
        cfg: { channels: { zalouser: { profile } } },
        prompter: createTestWizardPrompter({
          confirm: vi.fn(async ({ message }) =>
            ["Login via QR code now?", "Did you scan and approve the QR on your phone?"].includes(
              message,
            ),
          ),
        }),
        options: {
          beforePersistentEffect: async () => assertPersistentEffectCurrent(),
          assertPersistentEffectCurrent,
        },
      });
      try {
        await expect(
          Promise.race([entered.promise.then(() => "pending"), setup.then(() => "completed")]),
        ).resolves.toBe("pending");
        closed = true;
      } finally {
        release.resolve();
        await setup;
      }
      expect(await loadStoredZaloCredentials(profile)).toBeNull();
    });
  });

  it("persists the final API cookie jar and logs out without parent SQLite work", async () => {
    const registered = createDeferred<void>();
    afterCredentialRegister = () => registered.resolve();
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-zalouser-credentials-"));
    const profile = "qr-refresh";
    const callbackCookie = [{ key: "zpsid", value: "callback", domain: "chat.zalo.me" }];
    const refreshedCookie = [{ key: "zpsid", value: "refreshed", domain: "chat.zalo.me" }];
    const api = createMockApi({
      imei: "api-imei",
      userAgent: "api-user-agent",
      language: "vi",
      cookies: refreshedCookie,
    });

    mockQrLogin(api, callbackCookie);

    const native = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const Database = native.DatabaseSync;
    const sql = [
      vi.spyOn(native, "DatabaseSync"),
      ...(["close", "prepare", "exec"] as const).map((method) =>
        vi.spyOn(Database.prototype, method),
      ),
      ...(["get", "all", "run", "iterate"] as const).map((method) =>
        vi.spyOn(native.StatementSync.prototype, method),
      ),
    ];
    try {
      // Calibrate every observer and finish runtime capability checks before the cold flow.
      const calibration = openNodeSqliteDatabase(":memory:");
      calibration.exec("CREATE TABLE calibration (value INTEGER)");
      calibration.prepare("INSERT INTO calibration VALUES (?)").run(1);
      const query = calibration.prepare("SELECT value FROM calibration");
      query.get();
      query.all();
      Array.from(query.iterate());
      calibration.close();
      for (const call of sql) {
        expect(call).toHaveBeenCalled();
        call.mockClear();
      }
      await expect(access(path.join(stateDir, "state", "openclaw.sqlite"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
        await startZaloQrLogin({ profile, timeoutMs: 1000 });
        await registered.promise;

        const loginResult = await waitForZaloQrLogin({ profile, timeoutMs: 1000 });
        expect(loginResult.connected, loginResult.message).toBe(true);

        const stored = await readStoredCredentials(stateDir, profile);
        expect(stored.imei).toBe("api-imei");
        expect(stored.userAgent).toBe("api-user-agent");
        expect(stored.language).toBe("vi");
        expect(stored.cookie).toEqual(refreshedCookie);
        await expect(
          access(resolveLegacyZalouserCredentialsPath(profile, { OPENCLAW_STATE_DIR: stateDir })),
        ).rejects.toMatchObject({ code: "ENOENT" });
        await access(path.join(stateDir, "state", "openclaw.sqlite"));
        await expect(logoutZaloProfile(profile)).resolves.toMatchObject({
          cleared: true,
          loggedOut: true,
        });
        expect(await loadStoredZaloCredentials(profile)).toBeNull();
        await closeOpenClawStateDatabaseAsync();
        for (const call of sql) {
          expect(call).not.toHaveBeenCalled();
        }
      });
    } finally {
      sql.forEach((call) => call.mockRestore());
      await removeCredentialStateDir(stateDir);
    }
  });

  it("keeps a retired QR result from replacing the current registration's saved credentials", async () => {
    const stateDir = tempDirs.make("openclaw-zalouser-qr-retirement-");
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      const cookieJar = (value: string) => [{ key: "zpsid", value, domain: "chat.zalo.me" }];
      const sessionApi = (value: string) =>
        createMockApi({ imei: "device", userAgent: "agent", cookies: cookieJar(value) });
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const register = () => {
        const builder = createPluginRegistry({
          runtime: createPluginRuntimeMock(),
          logger: { info() {}, warn() {}, error() {}, debug() {} },
          activateGlobalSideEffects: false,
        });
        const record = createPluginRecord({ id: "zalouser", origin: "bundled" });
        builder.registry.plugins.push(record);
        const api = builder.createApi(record, { config: {}, registrationMode: "full" });
        const run = api.lifecycle.runInBackgroundContext!;
        run(() => {
          api.registerChannel({ plugin: zalouserPlugin });
          setZalouserRuntime(api.runtime);
          setupEntry.registerSetupRuntime?.(api);
        });
        return {
          run,
          gateway: builder.registry.channels[0]!.plugin.gateway!,
          close: () => disposePluginRegistryInstances(builder.registry),
        };
      };
      const profile = "managed-qr-retirement";
      const oldResult = createDeferred<API>();
      const oldStarted = createDeferred<void>();
      const oldAbort = vi.fn();
      const oldBeforeWrite = vi.fn(async () => {});
      createZaloMock.mockResolvedValueOnce({
        loginQR: (_options: unknown, callback?: (event: LoginQRCallbackEvent) => unknown) => {
          callback?.({
            type: LoginQRCallbackEventType.QRCodeGenerated,
            data: { code: "old-qr", image: "data:image/png;base64,abc123" },
            actions: { saveToFile: vi.fn(), retry: vi.fn(), abort: oldAbort },
          });
          oldStarted.resolve();
          return oldResult.promise;
        },
      });
      const old = register();
      let current: ReturnType<typeof register> | undefined;
      const currentStarted = createDeferred<void>();
      const currentResult = createDeferred<API>();
      let oldCompletion: Promise<void> | undefined;
      let currentCompletion: Promise<void> | undefined;
      let replacementStart: Promise<{ message: string }> | undefined;
      try {
        const starting = old.run(() =>
          startZaloQrLogin({
            profile,
            force: true,
            beforeCredentialPersistence: oldBeforeWrite,
          }),
        );
        await oldStarted.promise;
        // Observe the task without returning its promise from the background runner:
        // doing so would admit another background call that retirement must drain.
        oldCompletion = old.run(() =>
          getZaloSessionState().activeQrLogins.get(profile)!,
        ).waitPromise;
        await vi.advanceTimersByTimeAsync(150);
        expect((await starting).qrDataUrl).toBeDefined();
        await old.close();
        expect(oldAbort).toHaveBeenCalledOnce();

        current = register();
        createZaloMock.mockResolvedValueOnce({
          loginQR: () => {
            currentStarted.resolve();
            return currentResult.promise;
          },
        });
        replacementStart = current.gateway.loginWithQrStart!({ accountId: profile, force: true });
        await currentStarted.promise;
        currentCompletion = current.run(() =>
          getZaloSessionState().activeQrLogins.get(profile)!,
        ).waitPromise;
        currentResult.resolve(sessionApi("current"));
        await currentCompletion;
        await vi.advanceTimersByTimeAsync(150);
        expect((await replacementStart).message).toBe("Zalo already connected.");
        expect((await readStoredCredentials(stateDir, profile)).cookie).toEqual(
          cookieJar("current"),
        );
        await current.close();

        oldResult.resolve(sessionApi("retired"));
        await oldCompletion;
        // Producer fencing prevents dispatch; this is not a worker rejection claim.
        expect(oldBeforeWrite).not.toHaveBeenCalled();
        expect((await readStoredCredentials(stateDir, profile)).cookie).toEqual(
          cookieJar("current"),
        );
      } finally {
        currentResult.resolve(sessionApi("current"));
        oldResult.resolve(sessionApi("retired"));
        await vi.advanceTimersByTimeAsync(3000);
        await Promise.allSettled([oldCompletion, currentCompletion, replacementStart]);
        await old.close();
        await current?.close();
        vi.useRealTimers();
      }
    });
  });

  it("revalidates setup ownership immediately before QR credentials are written", async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-zalouser-credentials-"));
    const profile = "qr-stale-owner";
    const guardError = new Error("verified inference changed");
    const beforeCredentialPersistence = vi.fn(async () => {
      throw guardError;
    });
    const api = createMockApi({
      imei: "api-imei",
      userAgent: "api-user-agent",
      cookies: [{ key: "zpsid", value: "stale-owner", domain: "chat.zalo.me" }],
    });

    mockQrLogin(api);

    try {
      await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
        const started = await startZaloQrLogin({
          profile,
          timeoutMs: 1000,
          beforeCredentialPersistence,
        });
        const waited = await waitForZaloQrLogin({ profile, timeoutMs: 1000 });

        expect(`${started.message} ${waited.message}`).toContain(guardError.message);
        expect(beforeCredentialPersistence).toHaveBeenCalledTimes(1);
        expect(await loadStoredZaloCredentials(profile)).toBeNull();
      });
    } finally {
      await removeCredentialStateDir(stateDir);
    }
  });

  it("caps oversized QR start timeout before computing the polling deadline", async () => {
    let loginStarted = false;
    let postStartClockReads = 0;
    createZaloMock.mockImplementationOnce(async () => {
      loginStarted = true;
      return {
        loginQR: async () => new Promise(() => {}),
      };
    });
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      if (!loginStarted) {
        return 0;
      }
      return postStartClockReads++ === 0 ? 0 : MAX_TIMER_TIMEOUT_MS + 1;
    });
    try {
      const result = await startZaloQrLogin({
        profile: "qr-timeout-cap",
        timeoutMs: Number.MAX_SAFE_INTEGER,
      });

      expect(result.message).toBe(
        "Still preparing QR. Call wait to continue checking login status.",
      );
      expect(postStartClockReads).toBeGreaterThanOrEqual(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it.each(["persist", "read-only", "reorder"] as const)(
    "handles API cookie changes in %s mode",
    async (mode) => {
      const stateDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-zalouser-credentials-"));
      const profile = `cookies-${mode}`;
      const storedCookie = [
        { key: "zpsid", value: "stored", domain: "chat.zalo.me" },
        { key: "zpw", value: "secondary", domain: "chat.zalo.me" },
      ];
      const loginCookie = [{ key: "zpsid", value: "login", domain: "chat.zalo.me" }];
      const refreshedCookie = [{ key: "zpsid", value: "refreshed", domain: "chat.zalo.me" }];
      await seedStoredCredentials(stateDir, profile, {
        imei: "stored-imei",
        cookie: storedCookie,
        userAgent: "stored-user-agent",
        createdAt: "2026-04-01T00:00:00.000Z",
      });
      const storedBefore = await readStoredCredentials(stateDir, profile);
      let currentCookie = mode === "reorder" ? storedCookie : loginCookie;
      const api = createMockApi({
        imei: "stored-imei",
        userAgent: "stored-user-agent",
        language: "vi",
        cookies: () => currentCookie,
        getAllFriends: async () => {
          if (mode !== "reorder") {
            currentCookie = refreshedCookie;
          }
          return mode === "persist"
            ? [
                {
                  userId: "friend-1",
                  username: "friend-1",
                  displayName: "Friend One",
                  zaloName: "Friend One",
                  avatar: "",
                },
              ]
            : [];
        },
      });
      const login = vi.fn(async () => api);
      createZaloMock.mockResolvedValueOnce({ login });
      try {
        await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
          if (mode === "persist") {
            await expect(checkZaloAuthenticated(profile)).resolves.toBe(true);
            expect(login).toHaveBeenCalledWith({
              imei: "stored-imei",
              cookie: storedCookie,
              userAgent: "stored-user-agent",
              language: undefined,
            });
            const restored = await readStoredCredentials(stateDir, profile);
            expect(restored.cookie).toEqual(loginCookie);
            expect(restored.createdAt).toBe("2026-04-01T00:00:00.000Z");
            expect(restored.lastUsedAt).toMatch(ISO_TIMESTAMP_RE);
          }
          await expect(
            listZaloFriends(profile, {
              credentialPersistence: mode === "read-only" ? "read-only" : "persist",
            }),
          ).resolves.toStrictEqual(
            mode === "persist"
              ? [{ userId: "friend-1", displayName: "Friend One", avatar: undefined }]
              : [],
          );
          const stored = await readStoredCredentials(stateDir, profile);
          if (mode === "reorder") {
            currentCookie = [...storedCookie].toReversed();
            await expect(listZaloFriends(profile)).resolves.toStrictEqual([]);
            expect(await readStoredCredentials(stateDir, profile)).toEqual(stored);
          } else if (mode === "read-only") {
            expect(stored).toEqual(storedBefore);
          } else {
            expect(stored.cookie).toEqual(refreshedCookie);
            expect(stored.createdAt).toBe("2026-04-01T00:00:00.000Z");
            expect(stored.lastUsedAt).toMatch(ISO_TIMESTAMP_RE);
          }
        });
      } finally {
        await removeCredentialStateDir(stateDir);
      }
    },
  );

  it.each(["save", "logout", "failure"] as const)(
    "settles ordinary API refresh before returning after %s",
    async (outcome) => {
      const stateDir = tempDirs.make("openclaw-zalouser-credentials-");
      const profile = `settlement-${outcome}`;
      const storedCookie = [{ key: "zpsid", value: "stored", domain: "chat.zalo.me" }];
      const refreshedCookie = [{ key: "zpsid", value: "refreshed", domain: "chat.zalo.me" }];
      await seedStoredCredentials(stateDir, profile, {
        imei: "device",
        cookie: storedCookie,
        userAgent: "agent",
        createdAt: "2026-04-01T00:00:00.000Z",
      });
      let currentCookie = storedCookie;
      let nextCookie = refreshedCookie;
      const newestCookie = [{ key: "zpsid", value: "newest", domain: "chat.zalo.me" }];
      const secondApiCall = createDeferred<void>();
      let apiCalls = 0;
      let applyCalls = 0;
      let secondResult: Promise<unknown> | undefined;
      const api = createMockApi({
        imei: "device",
        userAgent: "agent",
        cookies: () => currentCookie,
        getAllFriends: async () => {
          currentCookie = nextCookie;
          if (++apiCalls === 2) {
            secondApiCall.resolve();
          }
          return [];
        },
      });
      createZaloMock.mockResolvedValueOnce({ login: async () => api });
      const entered = createDeferred<void>();
      const release = createDeferred<void>();
      try {
        await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
          await expect(getZaloUserInfo(profile)).resolves.toMatchObject({ userId: "user-1" });
          const syncOpen = vi.spyOn(getZalouserRuntime().state, "openSyncKeyedStore");
          beforeCredentialApply = async () => {
            applyCalls += 1;
            entered.resolve();
            await release.promise;
            if (outcome === "failure") {
              throw new Error("synthetic persistence failure");
            }
          };
          const result = listZaloFriends(profile);
          try {
            await expect(
              Promise.race([entered.promise.then(() => "pending"), result.then(() => "completed")]),
            ).resolves.toBe("pending");
            expect(syncOpen).not.toHaveBeenCalled();
            if (outcome === "logout") {
              await logoutZaloProfile(profile);
            } else if (outcome === "save") {
              nextCookie = newestCookie;
              secondResult = listZaloFriends(profile);
              await secondApiCall.promise;
              expect(applyCalls).toBe(1);
            }
          } finally {
            release.resolve();
            await Promise.all([result, secondResult]);
          }
          await expect(result).resolves.toEqual([]);
          const stored = await loadStoredZaloCredentials(profile);
          expect(stored?.cookie ?? null).toEqual(
            outcome === "logout" ? null : outcome === "failure" ? storedCookie : newestCookie,
          );
          if (outcome === "failure") {
            beforeCredentialApply = undefined;
            await listZaloFriends(profile);
            expect((await loadStoredZaloCredentials(profile))?.cookie).toEqual(refreshedCookie);
          }
          syncOpen.mockRestore();
        });
      } finally {
        release.resolve();
        resetPluginStateStoreForTests();
      }
    },
  );

  it("does not let a superseded restore overwrite or invalidate a replacement session", async () => {
    const stateDir = tempDirs.make("openclaw-zalouser-credentials-");
    const profile = "restore-logout";
    const cookie = [{ key: "zpsid", value: "stored", domain: "chat.zalo.me" }];
    await seedStoredCredentials(stateDir, profile, {
      imei: "device",
      cookie,
      userAgent: "agent",
      createdAt: "2026-04-01T00:00:00.000Z",
    });
    const originalFriends = vi.fn(async () => []);
    const replacementFriends = vi.fn(async () => []);
    const api = createMockApi({
      imei: "device",
      userAgent: "agent",
      cookies: cookie,
      getAllFriends: originalFriends,
    });
    const replacementCookie = [{ key: "zpsid", value: "replacement", domain: "chat.zalo.me" }];
    const replacementApi = createMockApi({
      imei: "replacement",
      userAgent: "agent",
      cookies: replacementCookie,
      getAllFriends: replacementFriends,
    });
    createZaloMock.mockResolvedValueOnce({ login: async () => api });
    createZaloMock.mockResolvedValueOnce({ login: async () => replacementApi });
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    beforeCredentialApply = async () => {
      entered.resolve();
      await release.promise;
    };
    try {
      await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
        const restored = checkZaloAuthenticated(profile);
        try {
          await expect(
            Promise.race([entered.promise.then(() => "pending"), restored.then(() => "completed")]),
          ).resolves.toBe("pending");
          await logoutZaloProfile(profile);
          beforeCredentialApply = undefined;
          await seedStoredCredentials(stateDir, profile, {
            imei: "replacement",
            cookie: replacementCookie,
            userAgent: "agent",
            createdAt: "2026-04-02T00:00:00.000Z",
          });
          await expect(getZaloUserInfo(profile.toUpperCase())).resolves.toMatchObject({
            userId: "user-1",
          });
        } finally {
          release.resolve();
          await restored;
        }
        await expect(restored).resolves.toBe(false);
        await expect(listZaloFriends(profile)).resolves.toEqual([]);
        expect((await loadStoredZaloCredentials(profile))?.cookie).toEqual(replacementCookie);
        expect(originalFriends).not.toHaveBeenCalled();
        expect(replacementFriends).toHaveBeenCalledOnce();
      });
    } finally {
      release.resolve();
      resetPluginStateStoreForTests();
    }
  });

  it.each([
    {
      name: "reaction",
      send: () =>
        sendZaloReaction({
          profile: "missing-session",
          threadId: "thread-1",
          msgId: "msg-1",
          cliMsgId: "cli-1",
          emoji: "like",
        }),
    },
    {
      name: "link",
      send: () => sendZaloLink("thread-1", "https://example.com", { profile: "missing-session" }),
    },
  ])("returns a missing-session error for $name", async ({ send }) => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), "openclaw-zalouser-credentials-"));
    try {
      await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
        const result = await send();
        expect(result.ok).toBe(false);
        expect(result.error).toContain("No saved Zalo session");
      });
    } finally {
      await removeCredentialStateDir(stateDir);
    }
  });
});
