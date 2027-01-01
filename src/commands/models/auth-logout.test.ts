import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileCredential, AuthProfileStore } from "../../agents/auth-profiles.js";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
  createOAuthRefreshCredential,
} from "../../agents/auth-profiles/credential-fixtures.test-support.js";
import { noteCommittedSharedAuthStoreOwnership } from "../../agents/auth-profiles/path-resolve.js";
import { loadPersistedAuthProfileStore } from "../../agents/auth-profiles/persisted.js";
import { withAuthProfileTestState } from "../../agents/auth-profiles/profile-mutations.test-support.js";
import { removeAuthProfilesAcrossOwnerStores } from "../../agents/auth-profiles/profiles.js";
import { resolveAuthProfileDatabasePath } from "../../agents/auth-profiles/sqlite.js";
import {
  loadAuthProfileStoreWithoutExternalProfiles,
  saveAuthProfileStore,
} from "../../agents/auth-profiles/store-runtime.js";
import * as catalogCredentials from "../../agents/plugin-model-catalog-credentials.js";
import * as catalogs from "../../agents/plugin-model-catalog.js";
import { createCliTtyMock } from "../../cli/test-runtime-capture.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createDirectChatContext } from "../../gateway/server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "../../gateway/server-methods.js";
import type { RespondFn } from "../../gateway/server-methods/types.js";
import { writeConfigMachineState } from "../../state/config-machine-state-write.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { createCapturingTestRuntime } from "../test-runtime-config-helpers.js";

const mocks = vi.hoisted(() => ({
  ensureAuthProfileStoreWithoutExternalProfiles: vi.fn<() => AuthProfileStore>(),
  removeAuthProfilesAcrossOwnerStores: vi.fn<typeof removeAuthProfilesAcrossOwnerStores>(),
  loadModelsConfig: vi.fn(),
  updateConfig: vi.fn(),
  refreshRunningGatewayAuthState: vi.fn(async () => undefined),
  confirm: vi.fn(async (_prompt: { message: string }) => true),
}));

vi.mock("../../agents/auth-profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/auth-profiles.js")>();
  const loadStore = mocks.ensureAuthProfileStoreWithoutExternalProfiles;
  const loadStoreAsync = async () => loadStore();
  return {
    ...actual,
    ensureAuthProfileStoreWithoutExternalProfiles: loadStore,
    ensureAuthProfileStoreWithoutExternalProfilesAsync: loadStoreAsync,
    loadAuthProfileStoreWithoutExternalProfiles: loadStore,
    loadAuthProfileStoreWithoutExternalProfilesAsync: loadStoreAsync,
    removeAuthProfilesAcrossOwnerStores: mocks.removeAuthProfilesAcrossOwnerStores,
  };
});

// mock-isolation: Config reads use the fixture rather than operator config files.
vi.mock("./load-config.js", () => ({ loadModelsConfig: mocks.loadModelsConfig }));

vi.mock("./shared.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./shared.js")>();
  return {
    ...actual,
    updateConfig: mocks.updateConfig,
  };
});

vi.mock("./auth-refresh.js", () => ({
  refreshRunningGatewayAuthState: mocks.refreshRunningGatewayAuthState,
}));

vi.mock("../../gateway/server-methods/models-auth-refresh.js", () => ({
  modelsAuthRefreshHandlers: {},
}));

vi.mock("../../gateway/model-auth-refresh.js", () => ({
  refreshModelAuthStateAfterMutation: vi.fn(async () => undefined),
}));

vi.mock("../../wizard/clack-prompter.js", () => ({
  createClackPrompter: () => ({ confirm: mocks.confirm }),
}));

const { modelsAuthLogoutCommand } = await import("./auth-logout.js");

const logout = (profileId: string) =>
  modelsAuthLogoutCommand({ profileId, yes: true }, createRuntime());

async function dispatchAuthLogout(
  cfg: OpenClawConfig,
  selection: { profileIds?: string[]; credentialType?: "api_key" },
): Promise<void> {
  const respond = vi.fn<RespondFn>();
  await handleGatewayRequest({
    req: {
      type: "req",
      id: crypto.randomUUID(),
      method: "models.authLogout",
      params: { provider: "openai", agentId: "main", ...selection },
    },
    respond,
    client: {
      connId: crypto.randomUUID(),
      connect: {
        role: "operator",
        scopes: ["operator.admin"],
        minProtocol: 1,
        maxProtocol: 1,
        client: { id: "cli", version: "test", platform: "test", mode: "cli" },
      },
    },
    isWebchatConnect: () => false,
    context: createDirectChatContext({
      getRuntimeConfig: () => ({ ...cfg, agents: { entries: { main: {} } } }),
    }),
  });
  const [ok, payload, error] = expectDefined(respond.mock.calls[0], "Gateway logout response");
  if (!ok) {
    throw new Error(expectDefined(error, "Gateway logout error").message);
  }
  expect(payload).toHaveProperty(
    "warning",
    "Credentials were removed, but the Gateway has not confirmed applying the change. Run `openclaw --profile default gateway restart` to apply it.",
  );
}

type ConfigMutator = (
  current: OpenClawConfig,
  context: { runtimeConfig: OpenClawConfig },
) => OpenClawConfig | Promise<OpenClawConfig>;
const createRuntime = () => createCapturingTestRuntime().runtime;

function trackConfig(initial: OpenClawConfig, afterWrite?: (cfg: OpenClawConfig) => void) {
  let current = initial;
  mocks.loadModelsConfig.mockImplementation(async () => current);
  mocks.updateConfig.mockImplementation(async (mutate: ConfigMutator) => {
    current = await mutate(current, { runtimeConfig: current });
    afterWrite?.(current);
    return current;
  });
  return () => current;
}

function authConfig(
  profiles: NonNullable<OpenClawConfig["auth"]>["profiles"],
  apiKey?: string,
): OpenClawConfig {
  const cfg: OpenClawConfig = {
    auth: { profiles, order: { openai: Object.keys(profiles ?? {}) } },
  };
  if (apiKey) {
    cfg.models = {
      providers: { openai: { baseUrl: "https://example.test/v1", models: [], apiKey } },
    };
  }
  return cfg;
}

function usePersistedStore(agentDir: string) {
  mocks.ensureAuthProfileStoreWithoutExternalProfiles.mockImplementation(() =>
    loadAuthProfileStoreWithoutExternalProfiles(agentDir),
  );
  mocks.removeAuthProfilesAcrossOwnerStores.mockImplementation((params) =>
    removeAuthProfilesAcrossOwnerStores({ ...params, agentDir }),
  );
}

function catalogDatabase(agentDir: string, main: string) {
  return openOpenClawAgentDatabase({
    agentId: agentDir === main ? "main" : "child",
    path: resolveAuthProfileDatabasePath(agentDir),
  }).db;
}

async function withStdinIsTty<T>(isTTY: boolean, run: () => Promise<T>): Promise<T> {
  const ttyMock = createCliTtyMock([process.stdin]);
  ttyMock.set(isTTY);
  try {
    return await run();
  } finally {
    ttyMock.restore();
  }
}

afterEach(() => vi.unstubAllEnvs());

describe("models auth logout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.removeAuthProfilesAcrossOwnerStores.mockImplementation(async (params) => {
      await params.beforeRemove?.(params.profileIds, []);
      return true;
    });
    mocks.confirm.mockResolvedValue(true);
    mocks.updateConfig.mockResolvedValue({});
    mocks.loadModelsConfig.mockResolvedValue({});
    mocks.ensureAuthProfileStoreWithoutExternalProfiles.mockReturnValue(
      createAuthProfileStoreFixture({
        "openai:manual": createOAuthRefreshCredential({ expires: 1_000_000 }),
      }),
    );
  });

  it.each([
    ["openai:missing", 'Auth profile "openai:missing" not found for agent "main"'],
    ["  ", "Missing profile id"],
  ])("refuses removal for profile %j", async (profileId, expected) => {
    await expect(
      modelsAuthLogoutCommand({ profileId, yes: true }, createRuntime()),
    ).rejects.toThrow(expected);
    expect(mocks.removeAuthProfilesAcrossOwnerStores).not.toHaveBeenCalled();
  });

  it("removes cached credential copies across agents without disabling another account", () =>
    withAuthProfileTestState("openclaw-auth-catalog-logout-", async ({ agentDirFor }) => {
      const main = agentDirFor("main");
      const child = agentDirFor("child");
      const selected = createApiKeyCredential("fixture", "selected-secret");
      const survivor = createApiKeyCredential("fixture", "surviving-secret");
      saveAuthProfileStore(createAuthProfileStoreFixture({ selected, survivor }), main);
      usePersistedStore(main);
      const retainedProvider = {
        api: "openai-completions",
        headers: { "X-Version": "1" },
        models: [{ id: "retained", apiKey: survivor.key, headers: {} }],
      };
      const catalog = {
        generatedBy: "openclaw-plugin-model-catalog-v1",
        providers: {
          fixture: {
            ...retainedProvider,
            apiKey: selected.key,
            headers: { ...retainedProvider.headers, Authorization: `Bearer ${selected.key}` },
            models: [{ ...retainedProvider.models[0], headers: { "X-Api-Key": selected.key } }],
          },
        },
      };
      const unusableProviders = [
        [selected.key],
        { apiKey: { value: selected.key } },
        { headers: [selected.key] },
        { headers: { Authorization: { token: selected.key } } },
        { models: { Authorization: selected.key } },
        { models: [selected.key] },
        { models: [{ id: "array-header", headers: { Authorization: [selected.key] } }] },
        { models: [{ id: "string-headers", headers: selected.key }] },
      ];
      const unusableCatalogs = [
        '{"apiKey":"selected-secret"',
        ...unusableProviders.map((fixture) =>
          JSON.stringify({ ...catalog, providers: { fixture } }),
        ),
      ];
      const scopes = ["plugin-model-catalog-v1", "plugin-model-catalog-migration-v1"];
      for (const agentDir of [main, child]) {
        await catalogs.replacePersistedPluginModelCatalogs({
          agentDir,
          pluginCatalogWrites: {
            [catalogs.encodePluginModelCatalogRelativePath("fixture")]: JSON.stringify(catalog),
          },
        });
        const db = catalogDatabase(agentDir, main);
        const insert = db.prepare(
          "INSERT INTO cache_entries (scope, key, value_json, updated_at) VALUES (?, ?, ?, 1)",
        );
        insert.run("plugin-model-catalog-migration-v1", "fixture", JSON.stringify(catalog));
        for (const scope of scopes) {
          for (const [index, contents] of unusableCatalogs.entries()) {
            insert.run(scope, `broken-${index}`, contents);
          }
        }
        insert.run("unrelated-cache", "keep", '{"value":"retained"}');
      }

      await logout("selected");

      expect(loadAuthProfileStoreWithoutExternalProfiles(main).profiles).toEqual({ survivor });
      for (const agentDir of [main, child]) {
        const db = catalogDatabase(agentDir, main);
        for (const scope of scopes) {
          const rows = db
            .prepare("SELECT key, value_json FROM cache_entries WHERE scope = ?")
            .all(scope) as Array<{ key: string; value_json: string }>;
          expect(rows.map(({ key, value_json }) => [key, JSON.parse(value_json)])).toEqual([
            ["fixture", { ...catalog, providers: { fixture: retainedProvider } }],
          ]);
        }
        expect(
          db.prepare("SELECT value_json FROM cache_entries WHERE scope = ?").get("unrelated-cache"),
        ).toEqual({ value_json: '{"value":"retained"}' });
      }
    }));

  it("removes config before credentials, restores both after cleanup fails, then permits retry", () =>
    withAuthProfileTestState("openclaw-logout-final-scrub-", async ({ agentDir }) => {
      const profileId = "openai:manual";
      const credential = createApiKeyCredential("openai", "retryable-secret");
      saveAuthProfileStore(createAuthProfileStoreFixture({ [profileId]: credential }), agentDir);
      const originalConfig = authConfig({ [profileId]: { provider: "openai", mode: "api_key" } });
      const readProfile = () =>
        loadAuthProfileStoreWithoutExternalProfiles(agentDir).profiles[profileId];
      const beforeDelete = vi.fn(() => expect(readProfile()).toEqual(credential));
      const liveConfig = trackConfig(structuredClone(originalConfig), (next) => {
        if (!next.auth?.profiles?.[profileId]) {
          expect(next.auth).toEqual({ profiles: {} });
          beforeDelete();
        }
      });
      usePersistedStore(agentDir);
      const scrub = catalogCredentials.removePersistedPluginModelCatalogCredentials;
      let calls = 0;
      using _ = vi
        .spyOn(catalogCredentials, "removePersistedPluginModelCatalogCredentials")
        .mockImplementation(async (params) => {
          calls += 1;
          if (calls === 1) {
            expect(readProfile()).toBeUndefined();
            throw new Error("synthetic final catalog write failure");
          }
          await scrub(params);
        });

      await expect(logout(profileId)).rejects.toThrow("saved credentials were restored");
      expect({ profile: readProfile(), auth: liveConfig().auth }).toEqual({
        profile: credential,
        auth: originalConfig.auth,
      });
      await logout(profileId);
      expect({ profile: readProfile(), auth: liveConfig().auth }).toEqual({
        profile: undefined,
        auth: { profiles: {} },
      });
      expect(beforeDelete).toHaveBeenCalledTimes(2);
    }));

  it.each(["profiles", "api_key"] as const)(
    "reconciles partial %s removal and retry without losing other bindings",
    async (mode) => {
      const allProfiles = mode === "profiles";
      const keyId = "openai:key";
      const otherId = "openai:other";
      const key: AuthProfileCredential = createApiKeyCredential("openai", "synthetic-key");
      const other: AuthProfileCredential = allProfiles
        ? createApiKeyCredential("openai", "synthetic-survivor")
        : { type: "token", provider: "openai", token: "synthetic-token" };
      const keyConfig = { provider: "openai", mode: "api_key" as const };
      const otherConfig = { provider: "openai", mode: other.type };
      const profiles = { [keyId]: keyConfig, [otherId]: otherConfig };
      const liveConfig = trackConfig(authConfig(profiles, otherId));
      const setStore = (entries: AuthProfileStore["profiles"]) =>
        mocks.ensureAuthProfileStoreWithoutExternalProfiles.mockReturnValue(
          createAuthProfileStoreFixture(entries),
        );
      setStore({ [keyId]: key, [otherId]: other });
      mocks.removeAuthProfilesAcrossOwnerStores
        .mockReset()
        .mockImplementationOnce(async (params) => {
          await params.beforeRemove?.(params.profileIds, []);
          if (allProfiles) {
            setStore({ [otherId]: other });
          }
          await params.onIncomplete?.(
            new Map(allProfiles ? [[otherId, other]] : [[keyId, key]]),
            [],
          );
          return false;
        })
        .mockImplementationOnce(async (params) => {
          await params.beforeRemove?.(params.profileIds, []);
          setStore(allProfiles ? {} : { [otherId]: other });
          return true;
        });
      const selection = allProfiles
        ? { profileIds: [keyId, otherId] }
        : { credentialType: "api_key" as const };
      await expect(dispatchAuthLogout(liveConfig(), selection)).rejects.toThrow(
        "could not be removed",
      );
      expect(liveConfig().auth).toEqual({
        profiles: allProfiles ? { [otherId]: otherConfig } : profiles,
        order: { openai: allProfiles ? [otherId] : [keyId, otherId] },
      });
      expect(liveConfig().models?.providers?.openai?.apiKey).toBe(otherId);
      vi.stubEnv("OPENCLAW_PROFILE", "default");
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      await dispatchAuthLogout(liveConfig(), allProfiles ? { profileIds: [otherId] } : selection);
      expect(liveConfig().auth).toEqual({
        profiles: allProfiles ? {} : { [otherId]: otherConfig },
        ...(allProfiles ? {} : { order: { openai: [otherId] } }),
      });
      expect(liveConfig().models?.providers?.openai?.apiKey).toBe(
        allProfiles ? undefined : otherId,
      );
    },
  );

  const sharedKey = createApiKeyCredential("openai", "shared-secret");
  const ownKey = createApiKeyCredential("openai", "own-secret");
  const token = { type: "token" as const, provider: "openai", token: "shared-token" };
  const signIn = (refresh: string, expires: number) =>
    createOAuthRefreshCredential({ refresh, accountId: "acct", expires });
  const older = signIn("older", Date.now() + 60_000);
  const newer = signIn("newer", Date.now() + 120_000);
  const inShared = "shared credentials";
  const inConfig = "auth settings in the config file";

  it.each<{
    name: string;
    held: Record<string, AuthProfileCredential>;
    agent: string;
    config?: OpenClawConfig;
    agents?: string[];
    stateDatabase?: boolean;
    losing?: string;
    places?: string;
    kept?: string[];
  }>([
    {
      name: "a shared key",
      held: { main: sharedKey },
      agent: "ops",
      losing: "main, dev",
      places: inShared,
    },
    {
      name: "main's key",
      held: { main: sharedKey },
      agent: "main",
      losing: "ops, dev",
      places: inShared,
    },
    {
      name: "a shared token listed in the config",
      held: { main: token },
      agent: "ops",
      config: { auth: { profiles: { "openai:manual": { provider: "openai", mode: "token" } } } },
      losing: "main, dev",
      places: `${inShared}, ${inConfig}`,
    },
    { name: "an own key", held: { main: sharedKey, ops: ownKey }, agent: "ops", kept: ["main"] },
    {
      name: "an own key in the shared order",
      held: { main: sharedKey, ops: ownKey },
      agent: "ops",
      config: { auth: { order: { openai: ["openai:backup", "openai:manual"] } } },
      places: inConfig,
      kept: ["main"],
    },
    {
      name: "an own key that a provider entry uses",
      held: { main: sharedKey, ops: ownKey },
      agent: "ops",
      config: {
        models: {
          providers: {
            openai: { baseUrl: "https://example.test/v1", apiKey: "openai:manual", models: [] },
          },
        },
      },
      places: inConfig,
      kept: ["main"],
    },
    {
      name: "copies of one sign-in",
      held: { ops: newer, dev: newer },
      agent: "ops",
      losing: "dev",
    },
    {
      name: "a newer shared sign-in than dev's own",
      held: { dev: older, main: newer },
      agent: "ops",
      losing: "main",
      places: inShared,
      kept: ["dev"],
    },
    {
      name: "a shared key in the state database while dev has its own",
      held: { main: sharedKey, dev: ownKey },
      agent: "ops",
      stateDatabase: true,
      losing: "main",
      places: inShared,
      kept: ["dev"],
    },
    {
      name: "the key of the only agent",
      held: { main: sharedKey },
      agent: "main",
      config: { auth: { order: { openai: ["openai:manual"] } } },
      agents: ["main"],
    },
  ])(
    "says what else a logout removes for $name",
    ({
      held,
      agent,
      config,
      agents = ["main", "ops", "dev"],
      stateDatabase,
      losing,
      places,
      kept = [],
    }) =>
      withAuthProfileTestState("openclaw-logout-other-agents-", async ({ agentDirFor }) => {
        const profileId = "openai:manual";
        if (stateDatabase) {
          writeConfigMachineState("auth.sharedStore", { location: "state-db" });
          noteCommittedSharedAuthStoreOwnership({ location: "state-db" });
        }
        for (const [id, credential] of Object.entries(held)) {
          saveAuthProfileStore(
            createAuthProfileStoreFixture({ [profileId]: credential }),
            stateDatabase && id === "main" ? undefined : agentDirFor(id),
          );
        }
        const holders = () =>
          agents.filter(
            (id) => loadPersistedAuthProfileStore(agentDirFor(id))?.profiles[profileId],
          );
        const before = holders();
        trackConfig({
          ...config,
          agents: { entries: Object.fromEntries(agents.map((id) => [id, {}])) },
        });
        usePersistedStore(agentDirFor(agent));
        const also = [
          ...(losing ? [`removed for: ${losing}`] : []),
          ...(places ? [`removed from: ${places}`] : []),
        ];
        const scope = also.map((removal) => ` It will also be ${removal}.`).join("");
        const { runtime, logs } = createCapturingTestRuntime();
        const ask = (isTTY: boolean) =>
          withStdinIsTty(isTTY, () => modelsAuthLogoutCommand({ profileId, agent }, runtime));

        await expect(ask(false)).rejects.toThrow(`without confirmation.${scope} Pass --yes`);
        mocks.confirm.mockResolvedValue(false);
        await ask(true);
        expect(mocks.confirm.mock.calls[0]?.[0].message.split(`from agent ${agent}?`)[1]).toBe(
          scope,
        );
        expect(holders()).toEqual(before);

        await modelsAuthLogoutCommand({ profileId, agent, yes: true }, runtime);

        expect(logs.filter((line) => line.startsWith("Also "))).toEqual(
          also.map((removal) => `Also ${removal}`),
        );
        expect(holders()).toEqual(kept);
      }),
  );

  it.each([true, false])("keeps unconfirmed credentials with stdin TTY=%s", async (isTTY) => {
    mocks.confirm.mockResolvedValue(false);
    await withStdinIsTty(isTTY, async () => {
      const { runtime, logs } = createCapturingTestRuntime();
      const removal = modelsAuthLogoutCommand({ profileId: "openai:manual" }, runtime);
      if (isTTY) {
        await removal;
        expect(logs).toContain("Cancelled.");
      } else {
        await expect(removal).rejects.toThrow("Pass --yes to remove it non-interactively.");
      }
      expect(mocks.removeAuthProfilesAcrossOwnerStores).not.toHaveBeenCalled();
    });
  });
});
