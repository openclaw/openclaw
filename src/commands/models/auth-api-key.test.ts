import fs from "node:fs";
import path from "node:path";
import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resolveAgentModelFallbacksOverride } from "../../agents/agent-scope.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  ensureAuthProfileStoreWithoutExternalProfiles,
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
  isProfileInCooldown,
  markAuthProfileSuccess,
  resolveApiKeyForProfile,
  replaceRuntimeAuthProfileStoreSnapshots,
  resolveAuthProfileOrder,
  setAuthProfileOrder,
} from "../../agents/auth-profiles.js";
import { loadPersistedAuthProfileStore } from "../../agents/auth-profiles/persisted.js";
import { upsertAuthProfileWithLockOrThrow } from "../../agents/auth-profiles/profiles.js";
import { resolveSessionAuthSelection } from "../../agents/auth-profiles/session-override.js";
import * as authStoreRuntime from "../../agents/auth-profiles/store-runtime.js";
import type { ApiKeyCredential, AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import { resolveProviderEntryApiKeyProfileReference } from "../../agents/model-auth-provider-config.js";
import { registerRuntimeConfigWriteListener } from "../../config/runtime-snapshot.js";
import {
  getRuntimeConfigWriteApplication,
  type RuntimeConfigWriteApplicationClaim,
} from "../../config/runtime-write-application.js";
import { resolveDefaultSessionStorePath } from "../../config/sessions/paths.js";
import {
  loadSessionEntryReadOnly,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { redactSensitiveText } from "../../logging/redact.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import {
  authProfileCredentialPublication,
  beginAuthProfileCredentialBatch,
} from "../../state/user-model-account-authority.js";
import { saveModelProviderApiKey } from "./auth-api-key.js";
import { removeModelAuthCredentials } from "./auth-logout.js";
import type { TokenPasteSurface } from "./auth-manual-input.js";
import * as configWriter from "./shared.js";

const tempDirs = createTempDirTracker();
const connection = { baseUrl: "http://127.0.0.1:9/v1", models: [] };
let stateDir: string;
const agentDir = (id: string) => path.join(stateDir, "agents", id, "agent");
const configPath = () => path.join(stateDir, "openclaw.json");
const writeConfig = (config: OpenClawConfig) =>
  fs.writeFileSync(configPath(), JSON.stringify(config));
const save = (
  apiKey = "synthetic-new-key",
  profileId?: string,
  options: Partial<Parameters<typeof saveModelProviderApiKey>[0]> = {},
) =>
  saveModelProviderApiKey({
    provider: "sample",
    apiKey,
    profileId,
    agentId: "writer",
    agentDir: agentDir("writer"),
    ...options,
  });
const profileConfig = { provider: "sample", mode: "api_key" as const };
const keyCredential = (key: string, provider = "sample"): ApiKeyCredential => ({
  type: "api_key",
  provider,
  key,
});
const externalCredential = (id: string): ApiKeyCredential => ({
  type: "api_key",
  provider: "sample",
  keyRef: { source: "env", provider: "default", id },
});
const profiles = (owner: string | null = "writer") =>
  loadPersistedAuthProfileStore(owner ? agentDir(owner) : undefined)?.profiles;
const readProvider = async () => (await readConfig()).models?.providers?.sample;
const configBytes = () => fs.readFileSync(configPath(), "utf8");
const replaceCredential = (profileId: string, credential: AuthProfileCredential, owner?: string) =>
  upsertAuthProfileWithLockOrThrow({
    profileId,
    credential,
    agentDir: owner ? agentDir(owner) : undefined,
  });
function beforeConfigUpdate(callback: () => Promise<unknown>) {
  const updateConfig = configWriter.updateConfig;
  vi.spyOn(configWriter, "updateConfig").mockImplementationOnce(async (mutator) => {
    await callback();
    return updateConfig(mutator);
  });
}

function seedKey(
  profileId: string,
  key: string,
  owner?: string,
  metadata: Pick<ApiKeyCredential, "copyToAgents" | "displayName" | "email"> = {},
) {
  return replaceCredential(profileId, { ...keyCredential(key), ...metadata }, owner);
}

async function readConfig() {
  return (await configWriter.loadValidConfigSnapshotOrThrow()).runtimeConfig;
}

function boundConfig(apiKey?: string): OpenClawConfig {
  return { models: { providers: { sample: { ...connection, apiKey } } } };
}
const sessionScope = (agentId: string, sessionKey = "global") => ({
  agentId,
  sessionKey,
  storePath: resolveDefaultSessionStorePath(agentId),
});
const readSession = (scope: ReturnType<typeof sessionScope>) =>
  loadSessionEntryReadOnly({ ...scope, readConsistency: "latest" });

function savedProfile(profileId = "sample:manual", owner: string | null = "writer") {
  return profiles(owner)?.[profileId];
}

async function remove(
  profileId: string,
  options: Partial<Parameters<typeof removeModelAuthCredentials>[0]> = {},
) {
  return removeModelAuthCredentials({
    cfg: options.cfg ?? (await readConfig()),
    agentDir: agentDir("writer"),
    profileIds: [profileId],
    ...options,
  });
}

beforeEach(() => {
  stateDir = tempDirs.make("openclaw-shared-api-key-");
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath());
  vi.stubEnv("OPENCLAW_AGENT_DIR", undefined);
  vi.stubEnv("OPENCLAW_OAUTH_DIR", undefined);
  writeConfig({ plugins: { allow: [] } });
});
afterEach(async () => {
  try {
    clearRuntimeAuthProfileStoreSnapshots();
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    tempDirs.cleanup();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

it.each([
  ["credential commit", false],
  ["credential commit", true],
  ["config transform", false],
  ["config transform", true],
] as const)("checks requester authority after %s (revoked=%s)", async (stage, revoke) => {
  await seedKey("sample:manual", "synthetic-before", "writer");
  const seeded = await readConfig();
  writeConfig({
    ...seeded,
    agents: { ...seeded.agents, defaults: { modelPolicy: { allow: ["other/*"] } } },
  });
  const beforeConfig = configBytes();
  const beforeProfiles = profiles();
  let callbackComplete = false;
  let revoked = false;
  const complete = () => {
    callbackComplete = true;
    revoked = revoke;
  };
  if (stage === "credential commit") {
    const update = authStoreRuntime.updateAuthProfileStoreWithLock;
    vi.spyOn(authStoreRuntime, "updateAuthProfileStoreWithLock").mockImplementation((params) =>
      update({
        ...params,
        updater: (...args) => {
          const changed = params.updater(...args);
          complete();
          return changed;
        },
      }),
    );
  } else {
    const updateConfig = configWriter.updateConfig;
    vi.spyOn(configWriter, "updateConfig").mockImplementation((mutator, ...options) =>
      updateConfig(
        async (...args) => {
          const next = await mutator(...args);
          complete();
          return next;
        },
        ...options,
      ),
    );
  }
  const error = `Requester revoked after ${stage}`;
  const assertCurrent = () => {
    if (revoked) {
      throw new Error(error);
    }
  };
  const nextKey = stage === "credential commit" ? "synthetic-after" : "synthetic-before";
  const result = save(nextKey, "sample:manual", { assertCurrent });
  if (revoke) {
    await expect(result).rejects.toThrow(error);
    expect(configBytes()).toBe(beforeConfig);
  } else {
    await expect(result).resolves.toMatchObject({ profileId: "sample:manual" });
    if (stage === "config transform") {
      const saved = await readConfig();
      expect(saved.auth?.profiles?.["sample:manual"]).toMatchObject(profileConfig);
      expect(saved.agents?.defaults?.modelPolicy?.allow).toEqual(["other/*", "sample/*"]);
    }
  }
  expect(callbackComplete).toBe(true);
  if (stage === "config transform") {
    expect(profiles()).toEqual(beforeProfiles);
  } else {
    expect(savedProfile()).toMatchObject({ key: revoke ? "synthetic-before" : "synthetic-after" });
  }
});

it("waits for the saved binding to reach the Gateway before allowing immediate removal", async () => {
  writeConfig(boundConfig("old-inline"));
  let claim: RuntimeConfigWriteApplicationClaim | undefined;
  const written = createDeferred();
  const updateConfig = configWriter.updateConfig;
  vi.spyOn(configWriter, "updateConfig").mockImplementationOnce(async (...args) => {
    const config = await updateConfig(...args);
    written.resolve();
    return config;
  });
  const stop = registerRuntimeConfigWriteListener((event) => {
    claim = getRuntimeConfigWriteApplication(event)?.claim() ?? undefined;
  });
  const response = save();
  try {
    await written.promise;
    expect(
      await Promise.race([response.then(() => "completed"), nextEventLoopTurn("pending")]),
    ).toBe("pending");
    const runtimeConfig = await readConfig();
    claim?.settle("applied");
    expect(await response).toEqual({ profileId: "sample:manual" });
    stop();
    await remove("sample:manual", { cfg: runtimeConfig, apiKeyProvider: "sample" });
    expect((await readProvider())?.apiKey).toBeUndefined();
    expect(savedProfile("sample:manual", null)).toBeUndefined();
  } finally {
    claim?.settle("failed");
    stop();
    await response;
  }
});

it.each(["restart-pending", "unclaimed"] as const)(
  "reports a saved key with a warning when config application is %s",
  async (status) => {
    const stop = registerRuntimeConfigWriteListener((event) => {
      if (status !== "unclaimed") {
        getRuntimeConfigWriteApplication(event)?.claim()?.settle(status);
      }
    });
    try {
      vi.stubEnv("OPENCLAW_PROFILE", "default");
      vi.stubEnv("OPENCLAW_CONTAINER_HINT", undefined);
      expect(await save()).toEqual({
        profileId: "sample:manual",
        warning:
          "API key saved, but the Gateway has not confirmed applying the provider settings. Run `openclaw --profile default gateway restart` to apply them.",
      });
      expect((await readConfig()).auth?.profiles?.["sample:manual"]).toEqual(profileConfig);
      expect(savedProfile()).toMatchObject({ key: "synthetic-new-key" });
    } finally {
      stop();
    }
  },
);

it.each([
  ["no auth order", undefined],
  ["the user's auth order", { sample: ["sample:plan"] }],
])("saving a key beside a subscription sign-in keeps %s", async (_, order) => {
  const signIn = { provider: "sample", mode: "oauth" as const };
  writeConfig({
    plugins: { allow: [] },
    auth: { profiles: { "sample:plan": signIn }, ...(order ? { order } : {}) },
  });

  await save();

  expect((await readConfig()).auth).toEqual({
    profiles: { "sample:plan": signIn, "sample:manual": profileConfig },
    ...(order ? { order } : {}),
  });
});

describe("provider alias API-key updates", () => {
  it.each([
    { provider: "minimax-cn", stored: "minimax" },
    { provider: "minimax", stored: "minimax-cn" },
    { provider: "minimax-cn", stored: "minimax-cn" },
  ])("updates $stored:manual in place via $provider", async ({ provider, stored }) => {
    const profileId = `${stored}:manual`;
    writeConfig({
      plugins: { allow: ["minimax"] },
      auth: { profiles: { [profileId]: { provider: stored, mode: "api_key" } } },
      agents: { defaults: { modelPolicy: { allow: ["other/*"] } } },
    });
    const metadata = {
      copyToAgents: false,
      displayName: "Saved alias",
      email: "saved@example.test",
    };
    await replaceCredential(
      profileId,
      { ...keyCredential("old-key", stored), ...metadata },
      "writer",
    );

    expect(await save("new-key", undefined, { provider })).toMatchObject({ profileId });

    expect(profiles()).toEqual({
      [profileId]: { ...keyCredential("new-key", stored), ...metadata },
    });
    const cfg = await readConfig();
    expect(cfg.auth?.profiles?.[profileId]).toEqual({ provider: stored, mode: "api_key" });
    expect(cfg.agents?.defaults?.modelPolicy?.allow).toEqual(["other/*", `${provider}/*`]);
  });

  it.each([
    { provider: "minimax-cn", stored: "minimax", baseUrl: connection.baseUrl },
    { provider: "arcee", stored: "arcee", baseUrl: "https://openrouter.ai/api/v1" },
    { provider: "arcee", stored: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
  ])(
    "keeps the $provider connection bound to $stored:manual",
    async ({ provider, stored, baseUrl }) => {
      const profileId = `${stored}:manual`;
      const binding = { baseUrl, models: [], apiKey: profileId };
      writeConfig({
        plugins: { allow: ["minimax", "arcee", "openrouter"] },
        models: { providers: { [provider]: binding } },
      });
      await replaceCredential(profileId, keyCredential("old-key", stored));

      expect(await save("new-key", undefined, { provider })).toMatchObject({ profileId });

      expect(savedProfile(profileId, null)).toEqual(keyCredential("new-key", stored));
      const cfg = await readConfig();
      expect(cfg.models?.providers?.[provider]).toEqual(binding);
      expect(cfg.auth?.profiles?.[profileId]).toEqual({ provider: stored, mode: "api_key" });
      const store = await ensureAuthProfileStoreWithoutExternalProfilesAsync(agentDir("writer"));
      expect(resolveProviderEntryApiKeyProfileReference({ cfg, store, provider })).toMatchObject({
        kind: "profile",
        profileId,
      });
      if (provider !== stored) {
        expect(resolveAuthProfileOrder({ cfg, store, provider })).toEqual([profileId]);
        expect(resolveAuthProfileOrder({ cfg, store, provider: stored })).toEqual([profileId]);
      }
    },
  );

  it("keeps the first Arcee key out of the OpenRouter account order", async () => {
    writeConfig({
      plugins: { allow: ["arcee", "openrouter"] },
      models: { providers: { arcee: { baseUrl: "https://openrouter.ai/api/v1", models: [] } } },
    });
    const { profileId } = await save("arcee-key", undefined, { provider: "arcee" });

    const cfg = await readConfig();
    const store = await ensureAuthProfileStoreWithoutExternalProfilesAsync(agentDir("writer"));
    expect(resolveAuthProfileOrder({ cfg, store, provider: "openrouter" })).toEqual([]);
    expect(
      resolveProviderEntryApiKeyProfileReference({ cfg, store, provider: "arcee" }),
    ).toMatchObject({
      kind: "profile",
      profileId: "arcee:manual",
    });
    expect(cfg.auth?.profiles?.[profileId]).toEqual({ provider: "arcee", mode: "api_key" });
    expect(savedProfile(profileId, null)).toEqual(keyCredential("arcee-key", "arcee"));
  });

  it("keeps an agent's OpenRouter key when Arcee has no binding", async () => {
    severalAgents({
      plugins: { allow: ["arcee", "openrouter"] },
      models: { providers: { arcee: { baseUrl: "https://openrouter.ai/api/v1", models: [] } } },
    });
    const { profileId } = await save("original", undefined, {
      provider: "openrouter",
      keepSharedKey: true,
    });
    expect(profileId).toMatch(/^openrouter:agent-key-/);
    const before = configBytes();

    await expect(
      save("new", undefined, { provider: "arcee", keepSharedKey: true }),
    ).rejects.toThrow("Settings → Models");
    expect(configBytes()).toBe(before);
    expect(profiles()).toEqual({ [profileId]: keyCredential("original", "openrouter") });
    expect(profiles(null) ?? {}).toEqual({});
  });

  it.each([undefined, "arcee:manual"])(
    "does not replace a different provider through an unbound endpoint alias (profile %s)",
    async (profileId) => {
      writeConfig({
        plugins: { allow: ["arcee", "openrouter"] },
        models: { providers: { arcee: { baseUrl: "https://openrouter.ai/api/v1", models: [] } } },
      });
      await replaceCredential("arcee:manual", keyCredential("original", "openrouter"));
      const before = configBytes();
      await expect(save("new", profileId, { provider: "arcee" })).rejects.toThrow(
        "another sign-in",
      );
      expect(configBytes()).toBe(before);
      expect(savedProfile("arcee:manual", null)).toEqual(keyCredential("original", "openrouter"));
    },
  );

  it("rotates a generated agent key omitted from the alias order", async () => {
    severalAgents({ plugins: { allow: ["minimax"] } });
    const options = { provider: "minimax-cn", keepSharedKey: true };
    const { profileId } = await save("first-key", undefined, options);
    expect(profileId).toMatch(/^minimax-cn:agent-key-/);
    const sharedId = "minimax:shared";
    await replaceCredential(sharedId, keyCredential("shared-key", "minimax"));
    const target = { agentDir: agentDir("writer"), provider: options.provider };
    await setAuthProfileOrder({ ...target, order: [sharedId] });

    const rotated = await save("second-key", undefined, options);
    expect(rotated.profileId).toBe(profileId);
    expect(rotated.warning).toContain("auth order leaves out this key");
    expect(profiles()).toEqual({ [profileId]: keyCredential("second-key", "minimax") });
    expect(loadPersistedAuthProfileStore(target.agentDir)?.order).toEqual({ minimax: [sharedId] });
    expect(savedProfile(sharedId, null)).toEqual(keyCredential("shared-key", "minimax"));
  });

  const ownershipError =
    "The API-key profile belongs to another sign-in. Manage that saved sign-in first.";
  it.each([
    { profileId: "xai:manual", credential: keyCredential("kept", "xai"), error: ownershipError },
    {
      profileId: "minimax:oauth",
      credential: {
        type: "oauth",
        provider: "minimax",
        access: "synthetic-access",
        refresh: "synthetic-refresh",
        expires: Date.now() + 60_000,
      },
      error: ownershipError,
    },
    {
      profileId: "minimax:env",
      credential: { ...externalCredential("MINIMAX_API_KEY"), provider: "minimax" },
      error: "This API-key profile uses an external secret reference",
    },
  ] as const)(
    "refuses to overwrite explicit profile $profileId",
    async ({ profileId, credential, error }) => {
      writeConfig({ plugins: { allow: ["minimax", "xai"] } });
      await replaceCredential(profileId, credential, "writer");
      const before = configBytes();

      await expect(save("new-key", profileId, { provider: "minimax-cn" })).rejects.toThrow(error);
      expect(savedProfile(profileId)).toEqual(credential);
      expect(configBytes()).toBe(before);
    },
  );
});

it.each(["configured", "explicit", "ordered"])(
  "replaces the %s key at its owner, preserving metadata and unselected accounts",
  async (selection) => {
    const profileId = "sample:work";
    const owner = selection === "ordered" ? "writer" : undefined;
    const metadata = {
      copyToAgents: false,
      displayName: "Stored account",
      email: "stored@example.test",
    };
    await seedKey(profileId, "old-key", owner, metadata);
    if (owner) {
      await seedKey("sample:backup", "kept-backup", owner);
      await setAuthProfileOrder({
        agentDir: agentDir(owner),
        provider: "sample",
        order: [profileId, "sample:backup"],
      });
    }
    const ownerDir = owner ? agentDir(owner) : undefined;
    const stored = loadPersistedAuthProfileStore(ownerDir)!;
    const failureState = {
      lastUsed: 1_700_000_000_000,
      cooldownUntil: Date.now() + 60_000,
      cooldownReason: "rate_limit" as const,
      lastRateLimitAt: 1_700_000_000_000,
    };
    stored.usageStats = {
      [profileId]: failureState,
      ...(owner ? { "sample:backup": failureState } : {}),
    };
    authStoreRuntime.saveAuthProfileStore(stored, ownerDir);
    const configuredProfile = {
      ...profileConfig,
      displayName: "Work",
      email: "work@example.test",
    };
    if (!owner) {
      writeConfig({
        plugins: { allow: [] },
        agents: { defaults: { model: "kept/model" } },
        auth: { profiles: { [profileId]: configuredProfile } },
        ...(selection === "configured" ? boundConfig(profileId) : {}),
      });
    }
    const result = await save(
      "synthetic-new-key",
      selection === "explicit" ? profileId : undefined,
    );
    const config = await readConfig();
    expect(config.auth?.profiles?.[profileId]).toMatchObject(profileConfig);
    expect(savedProfile(profileId, owner ?? null)).toMatchObject({
      key: "synthetic-new-key",
      ...metadata,
    });
    const usageStats = loadPersistedAuthProfileStore(ownerDir)?.usageStats;
    expect(usageStats?.[profileId]).toEqual({ lastUsed: failureState.lastUsed, errorCount: 0 });
    if (owner) {
      expect(usageStats?.["sample:backup"]).toEqual(failureState);
      expect(result).toMatchObject({ profileId });
      const store = ensureAuthProfileStoreWithoutExternalProfiles(agentDir(owner));
      expect(store.profiles[profileId]).toMatchObject({ key: "synthetic-new-key" });
      expect(store.profiles["sample:backup"]).toMatchObject({ key: "kept-backup" });
      expect(store.order?.sample).toEqual([profileId, "sample:backup"]);
      expect(config.models).toBeUndefined();
    } else {
      expect(result).toEqual({ profileId });
      expect(config.agents?.defaults?.model).toBe("kept/model");
      expect(config.models?.providers?.sample).toEqual(
        selection === "configured" ? { ...connection, apiKey: profileId } : undefined,
      );
      expect(config.auth?.profiles?.[profileId]).toEqual(configuredProfile);
      expect(savedProfile(profileId)).toBeUndefined();
      const reader = agentDir("reader");
      await expect(
        resolveApiKeyForProfile({
          cfg: config,
          store: ensureAuthProfileStoreWithoutExternalProfiles(reader),
          profileId,
          agentDir: reader,
        }),
      ).resolves.toMatchObject({ apiKey: "synthetic-new-key" });
    }
  },
);

const severalAgents = (config: OpenClawConfig = {}) =>
  writeConfig({
    plugins: { allow: [] },
    agents: { ownership: "explicit", entries: { main: {}, writer: {}, reader: {} } },
    ...config,
  });
const keyUsedBy = async (id: string) => {
  const cfg = await readConfig();
  const store = ensureAuthProfileStoreWithoutExternalProfiles(agentDir(id));
  const profileId = resolveAuthProfileOrder({ cfg, store, provider: "sample" })[0]!;
  expect(isProfileInCooldown(store, profileId)).toBe(id !== "writer");
  return (await resolveApiKeyForProfile({ cfg, store, profileId, agentDir: agentDir(id) }))?.apiKey;
};

it.each<[string, OpenClawConfig]>([
  ["no provider entry", {}],
  ["a provider entry without a key", boundConfig()],
])("saves one agent's key beside the shared key with %s", async (_, config) => {
  severalAgents(config);
  await seedKey("sample:default", "shared-key");
  expect(await save("writer-key", undefined, { keepSharedKey: true })).toMatchObject({
    profileId: "sample:default",
    warning: expect.stringContaining("Saved for writer only."),
  });
  const shared = loadPersistedAuthProfileStore()!;
  shared.usageStats = {
    "sample:default": { disabledUntil: Date.now() + 60_000, disabledReason: "billing" },
  };
  authStoreRuntime.saveAuthProfileStore(shared);
  const sharedBefore = loadPersistedAuthProfileStore();
  expect(await keyUsedBy("writer")).toBe("writer-key");
  const rotated = await save("writer-key-2", undefined, { keepSharedKey: true });
  expect(rotated.warning ?? "").not.toContain("Saved for writer only.");

  expect(await keyUsedBy("writer")).toBe("writer-key-2");
  expect(await keyUsedBy("reader")).toBe("shared-key");
  expect(loadPersistedAuthProfileStore()).toEqual(sharedBefore);
  expect((await readConfig()).models).toEqual(config.models);
});

it("says when another account can be used instead of one agent's new key", async () => {
  const listed = { "sample:a": profileConfig, "sample:b": profileConfig };
  severalAgents({ auth: { profiles: listed } });
  await seedKey("sample:a", "shared-a");
  await seedKey("sample:b", "shared-b");
  const saveOwn = () => save("writer-key", undefined, { keepSharedKey: true });
  const { profileId, warning } = await saveOwn();
  const other = profileId === "sample:a" ? "sample:b" : "sample:a";
  expect(warning).toContain(`writer can still use ${other} instead of this key.`);
  expect(warning).toContain(
    `models auth order set --provider sample --agent writer ${profileId} ${other}`,
  );
  const target = { agentDir: agentDir("writer"), provider: "sample" };
  await setAuthProfileOrder({ ...target, order: [profileId, other] });
  expect((await saveOwn()).warning ?? "").not.toContain("instead of this key");
  await replaceCredential("sample:plan", { type: "token", provider: "sample", token: "plan" });
  await setAuthProfileOrder({ ...target, order: ["sample:plan"] });
  expect((await saveOwn()).warning).toContain("writer's auth order leaves out this key.");
  expect(loadPersistedAuthProfileStore(target.agentDir)?.order).toEqual({
    sample: ["sample:plan"],
  });
});

it("replaces one agent's own key when a shared key is next in line", async () => {
  severalAgents({ auth: { profiles: { "sample:a": profileConfig, "sample:b": profileConfig } } });
  await seedKey("sample:a", "shared-a");
  await seedKey("sample:b", "shared-b");
  const own = agentDir("writer");
  const { profileId } = await save("writer-key", undefined, { keepSharedKey: true });
  const store = ensureAuthProfileStoreWithoutExternalProfiles(own);
  await markAuthProfileSuccess({ store, provider: "sample", profileId, agentDir: own });
  await save("writer-key-2", undefined, { keepSharedKey: true });
  expect(profiles()).toEqual({ [profileId]: keyCredential("writer-key-2") });
});

type Seed = [profileId: string, credential: AuthProfileCredential, owner?: string];
const plan = (token = "plan") => ({ type: "token", provider: "sample", token }) as const;
const generatedId = expect.stringMatching(/^sample:agent-key-[a-f0-9-]{36}$/);

it.each<[string, Seed[], OpenClawConfig["auth"], string[]?]>([
  [
    "shared sign-in and key",
    [
      ["sample:plan", plan()],
      ["sample:default", keyCredential("s")],
    ],
    {},
  ],
  [
    "own order",
    [
      ["sample:plan", plan()],
      ["sample:default", keyCredential("s")],
    ],
    {},
    ["sample:default"],
  ],
  [
    "reader's own sign-in",
    [
      ["sample:plan", plan(), "reader"],
      ["sample:default", keyCredential("s")],
    ],
    {},
  ],
  [
    "reader's own unused keys",
    [
      ["sample:plan", plan()],
      ["sample:default", keyCredential("s")],
      ["sample:manual", keyCredential("r1"), "reader"],
      ["sample:agent-writer", keyCredential("r2"), "reader"],
    ],
    {},
  ],
  [
    "reader's sign-in listed under the default name",
    [
      ["sample:manual", plan("r"), "reader"],
      ["sample:plan", plan()],
    ],
    {
      profiles: {
        "sample:manual": { provider: "sample", mode: "token" },
        "sample:plan": { provider: "sample", mode: "token" },
      },
    },
  ],
  ["nothing saved", [], {}],
])(
  "changes no other agent's accounts when saving one agent's key: %s",
  async (_, seeds, auth, writerOrder) => {
    severalAgents({ auth });
    for (const seed of seeds) {
      await replaceCredential(...seed);
    }
    if (writerOrder) {
      const target = { agentDir: agentDir("writer"), provider: "sample" };
      await setAuthProfileOrder({ ...target, order: writerOrder });
    }
    const accounts = async (id: string) => {
      const store = ensureAuthProfileStoreWithoutExternalProfiles(agentDir(id));
      return resolveAuthProfileOrder({ cfg: await readConfig(), store, provider: "sample" }).map(
        (profileId) => store.profiles[profileId],
      );
    };
    const others = async () => [
      (await readConfig()).auth,
      await accounts("main"),
      await accounts("reader"),
    ];
    const before = await others();
    for (const keepSharedKey of [true, true, false]) {
      const key = `writer-key-${String(keepSharedKey)}`;
      await save(key, undefined, { keepSharedKey });
      expect(await accounts("writer")).toContainEqual(keyCredential(key));
      expect(await others()).toEqual(before);
    }
    expect(Object.keys(profiles()!)).toHaveLength(1);
  },
);

it.each(["unlisted", "listed", "personal"])(
  "changes no other agent's accounts when replacing one agent's named key: %s plan",
  async (kind) => {
    const listed = { "sample:plan": { provider: "sample", mode: "token" } } as const;
    severalAgents(kind === "listed" ? { auth: { profiles: listed } } : {});
    await replaceCredential("sample:plan", plan());
    if (kind === "personal") {
      await replaceCredential("sample:own", plan("own"), "reader");
    }
    await replaceCredential("sample:office", keyCredential("reader-key"), "reader");
    await replaceCredential("sample:office", keyCredential("old-key"), "writer");
    const target = { agentDir: agentDir("writer"), provider: "sample" };
    await setAuthProfileOrder({ ...target, order: ["sample:office"] });
    const others = async () => {
      const cfg = await readConfig();
      const store = ensureAuthProfileStoreWithoutExternalProfiles(agentDir("reader"));
      return [cfg.auth, resolveAuthProfileOrder({ cfg, store, provider: "sample" })];
    };
    const before = await others();
    await save("new-key", "sample:office");
    expect(profiles()).toEqual({ "sample:office": keyCredential("new-key") });
    expect(await others()).toEqual(before);
  },
);

it("names one agent's key after nothing another agent can have", async () => {
  severalAgents();
  expect((await save()).profileId).toEqual(generatedId);
});

it("keeps one agent's sign-in when the default name belongs to it", async () => {
  severalAgents();
  await replaceCredential("sample:manual", plan());
  await replaceCredential("sample:plan", plan("own"), "writer");
  const before = configBytes();
  await expect(save("writer-key", undefined, { keepSharedKey: true })).rejects.toThrow(
    "The API-key profile belongs to another sign-in.",
  );
  expect(configBytes()).toBe(before);
  expect(profiles()).toEqual({ "sample:plan": plan("own") });
});

it("saves nothing for one agent when config binds the provider to a shared key", async () => {
  severalAgents(boundConfig("sample:existing"));
  await seedKey("sample:existing", "shared-key");
  const before = configBytes();
  await expect(save("writer-key", undefined, { keepSharedKey: true })).rejects.toThrow(
    "Nothing was saved. The sample key is set in config for all agents.",
  );
  expect(configBytes()).toBe(before);
  expect(profiles() ?? {}).toEqual({});
  expect(savedProfile("sample:existing", null)).toMatchObject({ key: "shared-key" });
});

it.each(["main", "main with its own directory", "sole agent", "explicit profile"])(
  "still replaces the shared key from the CLI for %s",
  async (target) => {
    if (target !== "sole agent") {
      severalAgents();
    }
    await seedKey("sample:manual", "shared-key");
    const id = target.startsWith("main") ? "main" : "writer";
    const dir = agentDir(target === "main with its own directory" ? "elsewhere" : id);
    const profileId = target === "explicit profile" ? "sample:manual" : undefined;
    const options = { agentId: id, agentDir: dir, keepSharedKey: true };
    await save("replacement-key", profileId, options);
    expect(savedProfile("sample:manual", null)).toMatchObject({ key: "replacement-key" });
  },
);

it.each(["main", "reader", "full-provider"])(
  "removes planned credentials and bindings through %s while retaining unselected state",
  async (caller) => {
    const fullProvider = caller === "full-provider";
    const owner = fullProvider ? "writer" : undefined;
    const callerDir = agentDir(fullProvider ? "writer" : caller);
    const boundId = fullProvider ? "sample:backup" : "sample:bound";
    await seedKey("sample:bound", "removed", owner);
    await seedKey("sample:backup", "kept", owner);
    writeConfig({
      plugins: { allow: [] },
      agents: { defaults: { model: "sample/model" } },
      auth: {
        profiles: { "sample:bound": profileConfig },
        order: { sample: ["sample:bound"], other: [] },
      },
      ...boundConfig(boundId),
    });
    await remove("sample:bound", {
      agentDir: callerDir,
      ...(fullProvider ? { provider: "sample" } : {}),
    });
    const config = await readConfig();
    expect(config.auth).toEqual({ profiles: {}, order: { other: [] } });
    expect(config.models?.providers?.sample).toEqual(connection);
    expect(config.agents?.defaults?.model).toBe("sample/model");
    const store = ensureAuthProfileStoreWithoutExternalProfiles(callerDir);
    expect(store.profiles["sample:bound"]).toBeUndefined();
    if (fullProvider) {
      expect(loadPersistedAuthProfileStore(callerDir)?.profiles).toEqual({});
      expect(config.models?.providers?.sample?.apiKey).toBeUndefined();
    } else {
      expect(store.profiles["sample:backup"]).toMatchObject({ key: "kept" });
    }
  },
);

it("deleting the selected account preserves the model and releases existing and new chats", async () => {
  const removedId = "sample:old";
  const replacementId = "sample:new";
  writeConfig({
    plugins: { allow: [] },
    agents: { entries: { writer: { model: `sample/astra@${removedId}` } } },
  });
  await seedKey(removedId, "removed", "writer");
  const scope = sessionScope("writer", "agent:writer:chat");
  const retainedSession = {
    sessionId: "existing-chat",
    updatedAt: 1,
    modelOverride: "astra",
    modelOverrideSource: "user" as const,
  };
  const retainedFallback = {
    source: "agent-patch" as const,
    ts: 3,
    prevModel: "luna",
    prevProvider: "sample",
  };
  await replaceSessionEntry(scope, {
    ...retainedSession,
    providerOverride: "sample",
    authProfileOverride: removedId,
    authProfileOverrideSource: "user",
    authProfileOverrideCompactionCount: 2,
    modelFallback: {
      ...retainedFallback,
      prevAuthProfileOverride: removedId,
      prevAuthProfileOverrideSource: "user",
      prevAuthProfileOverrideCompactionCount: 1,
    },
  });
  await remove(removedId);
  const cfg = await readConfig();
  expect(cfg.agents?.entries?.writer?.model).toBe("sample/astra");
  expect(ensureAuthProfileStoreWithoutExternalProfiles(agentDir("writer")).profiles).toEqual({});
  const existing = readSession(scope);
  expect(existing).toMatchObject(retainedSession);
  expect([
    existing?.authProfileOverride,
    existing?.authProfileOverrideSource,
    existing?.authProfileOverrideCompactionCount,
  ]).toEqual([undefined, undefined, undefined]);
  expect(existing?.modelFallback).toMatchObject(retainedFallback);
  expect(existing?.modelFallback?.prevAuthProfileOverride).toBeUndefined();
  await seedKey(replacementId, "replacement", "writer");
  const freshScope = { ...scope, sessionKey: "agent:writer:new" };
  await replaceSessionEntry(freshScope, { sessionId: "new-chat", updatedAt: 1 });
  for (const modelId of ["luna", "astra"]) {
    for (const target of [scope, freshScope]) {
      const sessionEntry = readSession(target)!;
      await expect(
        resolveSessionAuthSelection({
          cfg,
          agentId: "writer",
          agentDir: agentDir("writer"),
          provider: "sample",
          modelId,
          sessionEntry,
          sessionStore: { [target.sessionKey]: sessionEntry },
          sessionKey: target.sessionKey,
          storePath: target.storePath,
          isNewSession: target === freshScope,
        }),
      ).resolves.toMatchObject({ profileId: replacementId });
    }
  }
});

it("releases a shared default without changing another agent's independent same-ID account", async () => {
  const profileId = "sample:shared";
  const fallbacks = ["sample/luna@sample:backup"];
  const selectedModels = (suffix = "") => ({
    model: { primary: `sample/astra${suffix}`, fallbacks },
    utilityModel: `sample/luna${suffix}`,
  });
  const boundModels = selectedModels(`@${profileId}`);
  await seedKey(profileId, "shared");
  await seedKey(profileId, "independent", "reader");
  writeConfig({
    plugins: { allow: [] },
    agents: {
      ownership: "explicit",
      defaults: boundModels,
      entries: { main: {}, reader: {} },
    },
  });
  for (const id of ["main", "reader"]) {
    await replaceSessionEntry(sessionScope(id), {
      sessionId: `${id}-chat`,
      updatedAt: 1,
      authProfileOverride: profileId,
      authProfileOverrideSource: "user",
    });
  }
  await remove(profileId, { agentDir: agentDir("main") });
  const cfg = await readConfig();
  expect({
    model: cfg.agents?.defaults?.model,
    utilityModel: cfg.agents?.defaults?.utilityModel,
  }).toEqual(selectedModels());
  expect({
    model: cfg.agents?.entries?.reader?.model,
    utilityModel: cfg.agents?.entries?.reader?.utilityModel,
  }).toEqual(boundModels);
  expect(resolveAgentModelFallbacksOverride(cfg, "reader")).toEqual(fallbacks);
  expect(savedProfile(profileId, "reader")).toMatchObject({ key: "independent" });
  expect(readSession(sessionScope("main"))?.authProfileOverride).toBeUndefined();
  expect(readSession(sessionScope("reader"))?.authProfileOverride).toBe(profileId);
});

it("preserves an externally managed key and its binding when removing inline keys", async () => {
  const external = externalCredential("AUTH_B_EXTERNAL");
  await replaceCredential("sample:external", external, "writer");
  await seedKey("sample:inline", "removed", "writer");
  writeConfig(boundConfig("sample:external"));
  await remove("sample:inline", { apiKeyProvider: "sample" });
  expect(profiles()).toEqual({ "sample:external": external });
  expect((await readProvider())?.apiKey).toBe("sample:external");
});

it.each([
  "other-agent override",
  "local override",
  "other provider",
  "token",
  "bound secret",
  "default secret",
])("preserves %s when key replacement is refused", async (kind) => {
  const external = kind.endsWith("secret");
  const override = kind.endsWith("override");
  const profileId =
    kind === "local override"
      ? "sample:local"
      : kind === "bound secret"
        ? "sample:external"
        : "sample:manual";
  const owner = external ? undefined : kind === "other-agent override" ? "reader" : "writer";
  const credential: AuthProfileCredential = external
    ? { ...externalCredential("SAMPLE_API_KEY"), copyToAgents: false }
    : kind === "token"
      ? { type: "token", provider: "sample", token: "kept" }
      : kind === "other provider"
        ? keyCredential("kept", "other")
        : {
            ...keyCredential("kept-local"),
            ...(kind === "local override" ? { copyToAgents: false } : {}),
          };
  const config: OpenClawConfig = external
    ? boundConfig(kind === "bound secret" ? profileId : undefined)
    : override
      ? boundConfig(kind === "local override" ? profileId : "old-inline")
      : { plugins: { allow: [] } };
  const error = external
    ? "uses an external secret reference"
    : override
      ? "An agent already overrides this shared key"
      : "belongs to another sign-in";
  await replaceCredential(profileId, credential, owner);
  writeConfig(config);
  const before = configBytes();
  await expect(save()).rejects.toThrow(error);
  expect(configBytes()).toBe(before);
  expect(savedProfile(profileId, owner ?? null)).toEqual(credential);
  expect((await readConfig()).models).toEqual(config.models);
});

it.each([false, true])(
  "preserves a shared key when an agent override wins the write wait (existing database=%s)",
  async (existingDatabase) => {
    const profileId = "sample:shared";
    await seedKey(profileId, "synthetic-before");
    if (existingDatabase) {
      await seedKey("sample:other", "synthetic-other", "reader");
    }
    writeConfig({
      agents: { ownership: "explicit", entries: { writer: {}, reader: {} } },
      models: { providers: { sample: { ...connection, apiKey: profileId } } },
    });
    const beforeConfig = fs.readFileSync(configPath(), "utf8");
    const update = authStoreRuntime.updateAuthProfileStoreWithLock;
    vi.spyOn(authStoreRuntime, "updateAuthProfileStoreWithLock").mockImplementationOnce(
      async (params) => {
        await seedKey(profileId, "synthetic-override", "reader");
        return update(params);
      },
    );

    await expect(save()).rejects.toThrow("An agent already overrides this shared key");
    expect(loadPersistedAuthProfileStore()?.profiles[profileId]).toMatchObject({
      key: "synthetic-before",
    });
    expect(loadPersistedAuthProfileStore(agentDir("reader"))?.profiles[profileId]).toMatchObject({
      key: "synthetic-override",
    });
    expect(fs.readFileSync(configPath(), "utf8")).toBe(beforeConfig);
  },
);

it.each(
  (["key write", "config application"] as const).flatMap((stage) =>
    (["settled", "unknown", "closed", "override", "revoked"] as const).map((ending) => ({
      stage,
      ending,
    })),
  ),
)("joins pending credentials during $stage ($ending)", async ({ stage, ending }) => {
  await seedKey("sample:other", "unrelated", "reader");
  writeConfig({
    agents: { ownership: "explicit", entries: { writer: {}, reader: {} } },
    ...boundConfig("old-inline"),
  });
  const beforeConfig = configBytes();
  const entered = createDeferred();
  const context = captureOpenClawStateWorkerContext();
  const rootIdentity = `${context.admission.identity.key}:${context.admission.identity.birthtime ?? ""}`;
  let committedKeys = 0;
  const unsubscribe = authProfileCredentialPublication.subscribeFacts((change) => {
    if (
      change.kind === "committed" &&
      change.receipt.source.identity === rootIdentity &&
      change.receipt.facts.get("store")?.kind === "postimage"
    ) {
      committedKeys += 1;
    }
  });
  let batch: ReturnType<typeof beginAuthProfileCredentialBatch> | undefined;
  const beginPublication = () => {
    batch = beginAuthProfileCredentialBatch(context);
    entered.resolve();
  };
  if (stage === "key write") {
    const update = authStoreRuntime.updateAuthProfileStoreWithLock;
    vi.spyOn(authStoreRuntime, "updateAuthProfileStoreWithLock").mockImplementationOnce((params) =>
      update({
        ...params,
        updater: (...args) => {
          beginPublication();
          return params.updater(...args);
        },
      }),
    );
  } else {
    const updateConfig = configWriter.updateConfig;
    vi.spyOn(configWriter, "updateConfig").mockImplementationOnce((mutator, ...options) =>
      updateConfig(
        (...args) => {
          beginPublication();
          return mutator(...args);
        },
        ...options,
      ),
    );
  }
  let revoked = false;
  const response = save(undefined, undefined, {
    assertCurrent: () => {
      if (revoked) {
        throw new Error("Requester revoked while credentials were pending");
      }
    },
  }).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  try {
    await entered.promise;
    expect(await Promise.race([response.then(() => "settled"), nextEventLoopTurn("pending")])).toBe(
      "pending",
    );
    expect(committedKeys).toBe(stage === "key write" ? 0 : 1);
    expect(configBytes()).toBe(beforeConfig);
    if (ending === "closed") {
      await closeOpenClawStateDatabaseAsync();
    } else {
      if (ending === "override") {
        await seedKey("sample:manual", "agent-override", "reader");
      }
      revoked = ending === "revoked";
      batch?.finish(ending !== "unknown");
    }
    const outcome = await response;
    if (ending === "settled") {
      expect(outcome).toMatchObject({ value: { profileId: "sample:manual" } });
      expect((await readProvider())?.apiKey).toBe("sample:manual");
      expect(savedProfile("sample:manual", null)).toMatchObject({ key: "synthetic-new-key" });
      expect(committedKeys).toBe(1);
    } else {
      const reason =
        ending === "override"
          ? "An agent already overrides this shared key"
          : ending === "unknown"
            ? "Auth profile credential authority is unavailable"
            : ending === "revoked"
              ? "Requester revoked while credentials were pending"
              : "read admission";
      expect(outcome).toMatchObject({
        error: expect.objectContaining({ message: expect.stringContaining(reason) }),
      });
      expect(configBytes()).toBe(beforeConfig);
      expect(committedKeys).toBe(stage === "key write" ? 0 : 1);
    }
  } finally {
    batch?.finish(true);
    await response;
    unsubscribe();
  }
});

it("does not retry a pending credential write when its cleanup also failed", async () => {
  await seedKey("sample:other", "unrelated", "reader");
  writeConfig({
    agents: { ownership: "explicit", entries: { writer: {}, reader: {} } },
    ...boundConfig("old-inline"),
  });
  const beforeConfig = configBytes();
  const failed = createDeferred();
  let batch: ReturnType<typeof beginAuthProfileCredentialBatch> | undefined;
  let failure: AggregateError | undefined;
  const update = authStoreRuntime.updateAuthProfileStoreWithLock;
  const attempts = vi
    .spyOn(authStoreRuntime, "updateAuthProfileStoreWithLock")
    .mockImplementationOnce(async (params) => {
      try {
        return await update({
          ...params,
          updater: (...args) => {
            batch = beginAuthProfileCredentialBatch(captureOpenClawStateWorkerContext());
            return params.updater(...args);
          },
        });
      } catch (error) {
        failure = new AggregateError([error, new Error("Cleanup failed")], "Cleanup failed", {
          cause: error,
        });
        throw failure;
      } finally {
        failed.resolve();
      }
    });
  const response = save().then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  try {
    await failed.promise;
    expect(await Promise.race([response, nextEventLoopTurn("still pending")])).toEqual({
      error: failure,
    });
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(configBytes()).toBe(beforeConfig);
    expect(savedProfile("sample:manual", null)).toBeUndefined();
  } finally {
    batch?.finish(true);
    await response;
  }
});

it.each<{ label: string; surface?: TokenPasteSurface; expected: RegExp }>([
  {
    label: "local CLI path",
    surface: undefined,
    expected:
      /Use openclaw models auth paste-token --provider openai --agent coder for token auth material\./,
  },
  {
    label: "Gateway-delegated CLI path",
    surface: "cli-via-gateway",
    expected:
      /Stop the Gateway through its service owner first, then run openclaw models auth paste-token --provider openai --agent coder for token auth material\./,
  },
  {
    label: "direct Gateway RPC path",
    surface: "gateway-rpc",
    expected:
      /Use an OpenAI API key instead, or connect OpenAI with Codex login or Sign in with ChatGPT in Settings → Models\./,
  },
])(
  "rejects a JWT-shaped OpenAI key on the $label with the matching recovery action",
  async ({ surface, expected }) => {
    const jwtLikeToken = ["eyJhbGciOiJub25l", "eyJzdWIiOiJjb2RleCJ9", "signature123456"].join(".");
    await expect(
      save(jwtLikeToken, undefined, {
        provider: "openai",
        agentSelector: "coder",
        ...(surface ? { tokenPasteSurface: surface } : {}),
      }),
    ).rejects.toThrow(expected);
    expect(configBytes()).not.toContain("openai:manual");
  },
);

it("reports saved key material separately from failed config application and redacts it", async () => {
  vi.spyOn(configWriter, "updateConfig").mockRejectedValueOnce(new Error("config write failed"));
  await expect(save("ordinary-fixture\r\n-key-8304")).rejects.toThrow(
    "API key saved, but provider settings could not be applied",
  );
  expect(savedProfile()).toMatchObject({ key: "ordinary-fixture-key-8304" });
  expect(redactSensitiveText("error: ordinary-fixture-key-8304")).not.toContain(
    "ordinary-fixture-key-8304",
  );
});
it.each(["concurrent token", "concurrent reference", "durable token"])(
  "preserves a %s despite a stale API-key snapshot during removal",
  async (kind) => {
    const profileId = "sample:race";
    const replacement: AuthProfileCredential =
      kind === "concurrent reference"
        ? externalCredential("AUTH_B_REPLACEMENT")
        : { type: "token", provider: "sample", token: "kept-replacement" };
    const installReplacement = async () => {
      await replaceCredential(profileId, replacement, "writer");
      replaceRuntimeAuthProfileStoreSnapshots([
        {
          agentDir: agentDir("writer"),
          store: {
            version: 1,
            profiles: { [profileId]: keyCredential("stale-key") },
          },
        },
      ]);
    };
    writeConfig(boundConfig(profileId));
    if (kind === "durable token") {
      await installReplacement();
    } else {
      await seedKey(profileId, "old-key", "writer");
      beforeConfigUpdate(installReplacement);
    }
    await expect(remove(profileId, { apiKeyProvider: "sample" })).rejects.toThrow("changed");
    expect(savedProfile(profileId)).toEqual(replacement);
    expect((await readProvider())?.apiKey).toBe(profileId);
  },
);

it("retains the credential when config reference cleanup fails", async () => {
  const { profileId } = await save();
  vi.spyOn(configWriter, "updateConfig").mockRejectedValueOnce(new Error("config write failed"));
  await expect(remove(profileId)).rejects.toThrow("config write failed");
  expect(savedProfile(profileId)).toMatchObject({ key: "synthetic-new-key" });
});

it("preserves a new profile and binding added after full-provider removal was planned", async () => {
  await save("old-key", "sample:old");
  const config = await readConfig();
  beforeConfigUpdate(async () => {
    await replaceCredential(
      "sample:new",
      { type: "token", provider: "sample", token: "kept-new-token" },
      "writer",
    );
    writeConfig(boundConfig("sample:new"));
  });
  await expect(remove("sample:old", { cfg: config, provider: "sample" })).rejects.toThrow(
    "could not be removed",
  );
  expect(savedProfile("sample:new")).toMatchObject({ token: "kept-new-token" });
  expect((await readProvider())?.apiKey).toBe("sample:new");
});

it.each([
  { name: "API-key-only", selection: { apiKeyProvider: "sample" } },
  { name: "full-provider", selection: { provider: "sample" } },
])(
  "restores config after a concurrent same-profile replacement rejects $name removal",
  async ({ selection }) => {
    const profileId = "sample:race";
    await seedKey(profileId, "old-key", "writer");
    writeConfig({
      ...boundConfig(profileId),
      agents: { entries: { writer: { model: `sample/astra@${profileId}` } } },
      auth: { profiles: { [profileId]: profileConfig }, order: { sample: [profileId] } },
    });
    const config = await readConfig();
    beforeConfigUpdate(() => seedKey(profileId, "replacement-key", "writer"));

    await expect(remove(profileId, { cfg: config, ...selection })).rejects.toThrow(
      "could not be removed",
    );

    expect(savedProfile(profileId)).toMatchObject({ key: "replacement-key" });
    const restored = await readConfig();
    expect(restored.agents?.entries?.writer?.model).toBe(`sample/astra@${profileId}`);
    expect(restored.auth?.profiles?.[profileId]).toEqual(profileConfig);
    expect(restored.auth?.order?.sample).toEqual([profileId]);
    expect(restored.models?.providers?.sample?.apiKey).toBe(profileId);
  },
);

it.each(["sample:backup", undefined])(
  "preserves a newer provider binding of %s after key entry",
  async (apiKey) => {
    for (const profileId of ["sample:original", "sample:backup"]) {
      await seedKey(profileId, profileId);
    }
    writeConfig(boundConfig("sample:original"));
    const config = await readConfig();
    const updated = { ...connection, apiKey };
    writeConfig({ models: { providers: { sample: updated } } });

    await expect(save("replacement-key", undefined, { config })).rejects.toThrow(
      "API key saved, but provider settings could not be applied",
    );
    expect(await readProvider()).toEqual(updated);
    expect(profiles(null)).toMatchObject({
      "sample:original": { key: "replacement-key" },
      "sample:backup": { key: "sample:backup" },
    });
  },
);

it("keeps the active OAuth connection when saving an explicit backup profile", async () => {
  const provider = { ...connection, auth: "oauth" as const, apiKey: "existing-connection-key" };
  writeConfig({ models: { providers: { sample: provider } } });
  expect(await save("backup-key", "sample:backup")).toMatchObject({
    profileId: "sample:backup",
  });
  expect((await readConfig()).models?.providers?.sample).toEqual(provider);
  expect(savedProfile("sample:backup")).toMatchObject({ key: "backup-key" });
});

it("stores the llmman local marker as the provider's key without writing a connection", async () => {
  expect(await save("llmman-local", undefined, { provider: "llmman" })).toMatchObject({
    profileId: "llmman:manual",
  });
  expect(savedProfile("llmman:manual")).toMatchObject({
    type: "api_key",
    provider: "llmman",
    key: "llmman-local",
  });
  expect((await readConfig()).models?.providers?.llmman).toBeUndefined();
});
