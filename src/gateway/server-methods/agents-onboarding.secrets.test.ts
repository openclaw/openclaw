import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import {
  noteCommittedSharedAuthStoreOwnership,
  SHARED_AUTH_STORE_STATE_KEY,
} from "../../agents/auth-profiles/path-resolve.js";
import { upsertAuthProfileAsync } from "../../agents/auth-profiles/profiles.js";
import { getRuntimeAuthProfileStoreSnapshotCore } from "../../agents/auth-profiles/runtime-snapshots.js";
import {
  ensureAuthProfileStoreAsync,
  updateAuthProfileStoreWithLock,
} from "../../agents/auth-profiles/store-runtime.js";
import { runEmbeddedAgent as runEmbeddedAgentOwner } from "../../agents/embedded-agent.js";
import { resolveApiKeyForProviderCore } from "../../agents/model-auth.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import * as runtimeSnapshot from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  activateSecretsRuntimeSnapshotWithSource,
  clearSecretsRuntimeSnapshot,
  prepareSecretsRuntimeSnapshot,
} from "../../secrets/runtime.js";
import { writeSecretStoreEntry } from "../../secrets/store/secret-store.js";
import { writeConfigMachineState } from "../../state/config-machine-state-write.js";
import { createTempHomeEnv, type TempHomeEnv } from "../../test-utils/temp-home.js";
import { prepareAgentOnboarding } from "./agents-onboarding.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

// mock-isolation: Exercise the real onboarding probe and auth owners without a live model request.
vi.mock("../../agents/embedded-agent.js", () => ({ runEmbeddedAgent: vi.fn() }));

const profileId = "fixture:github";
const sharedSecretId = "SHARED_COPILOT_TOKEN";
const sharedTokenValue = "synthetic-shared-token";
const mainPrivateSecretId = "MAIN_PRIVATE_TOKEN";
const mainPrivateTokenValue = "synthetic-main-private-token";
const sharedSecretRef = { source: "store", provider: "default", id: sharedSecretId } as const;
const mainPrivateSecretRef = {
  source: "store",
  provider: "default",
  id: mainPrivateSecretId,
} as const;
const modelTransport = { modelId: "test-model", modelApi: "openai-responses" } as const;
const probeResult = {
  meta: {
    durationMs: 1,
    finalAssistantVisibleText: "OK",
    executionTrace: { winnerProvider: "fixture", winnerModel: "test-model" },
  },
};

let temp: TempHomeEnv;
let configPath: string;

const readSnapshot = () =>
  readConfigFileSnapshot({ observe: false, pluginValidation: "core-only" });

async function writeBaseConfig(overrides?: Partial<OpenClawConfig>): Promise<OpenClawConfig> {
  const cfg: OpenClawConfig = {
    agents: {
      defaults: { model: "fixture/test-model" },
      entries: { main: {} },
    },
    auth: {
      profiles: {
        [profileId]: { provider: "fixture", mode: "token" },
        ...overrides?.auth?.profiles,
      },
    },
    ...(overrides?.secrets ? { secrets: overrides.secrets } : {}),
    models: {
      providers: {
        fixture: {
          baseUrl: "https://provider.example/v1",
          api: "openai-responses",
          models: [
            {
              id: "test-model",
              name: "Test Model",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 4096,
            },
          ],
        },
        ...overrides?.models?.providers,
      },
    },
  };
  await fs.writeFile(configPath, JSON.stringify(cfg));
  return cfg;
}

function setSharedStoreOwnership(location: "state-db" | "legacy-main") {
  writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location });
  noteCommittedSharedAuthStoreOwnership({ location });
}

async function activateGatewaySnapshot(allowUnavailableSecretOwners = false) {
  const snapshot = await readSnapshot();
  expect(snapshot.valid, JSON.stringify(snapshot.issues)).toBe(true);
  const prepared = await prepareSecretsRuntimeSnapshot({
    config: snapshot.sourceConfig,
    env: process.env,
    manifestRegistry: { plugins: [] },
    loadablePluginOrigins: new Map(),
    allowUnavailableSecretOwners,
  });
  activateSecretsRuntimeSnapshotWithSource(prepared, snapshot.sourceConfig);
  runtimeSnapshot.setRuntimeConfigAppliedHash(
    runtimeSnapshot.hashRuntimeConfigValue(snapshot.sourceConfig),
  );
  return snapshot;
}

function createGatewayOptions(
  runtimeConfig: OpenClawConfig,
  signal?: AbortSignal,
): GatewayRequestHandlerOptions {
  return {
    req: { type: "req", id: "agents-create", method: "agents.create" },
    params: { name: "New agent", onboarding: true },
    context: {
      getRuntimeConfig: () => runtimeConfig,
      isConfigReloadSettled: () => true,
    },
    client: { connect: { client: { mode: "ui" }, scopes: ["operator.admin"] } },
    respond: vi.fn(),
    ...(signal ? { signal } : {}),
  } as unknown as GatewayRequestHandlerOptions;
}

function mockProbeAuthResolution(onResolved?: (apiKey: string | undefined) => void) {
  vi.mocked(runEmbeddedAgentOwner).mockImplementation(async (params) => {
    const store = await ensureAuthProfileStoreAsync(params.agentDir, {
      readOnly: true,
      allowKeychainPrompt: false,
      config: params.config,
    });
    const auth = await resolveApiKeyForProviderCore({
      cfg: params.config,
      provider: "fixture",
      ...modelTransport,
      agentDir: params.agentDir,
      store,
      signal: params.abortSignal,
    });
    onResolved?.(auth.apiKey);
    return probeResult;
  });
}

beforeEach(async () => {
  temp = await createTempHomeEnv("openclaw-agents-onboarding-secrets-");
  configPath = path.join(temp.home, ".openclaw", "openclaw.json");
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  clearSecretsRuntimeSnapshot();
  vi.mocked(runEmbeddedAgentOwner).mockReset();
});

afterEach(async () => {
  clearSecretsRuntimeSnapshot();
  runtimeSnapshot.setRuntimeConfigAppliedHash(null);
  vi.restoreAllMocks();
  delete process.env.OPENCLAW_CONFIG_PATH;
  await temp.restore();
});

it.each(["state-db", "legacy-main"] as const)(
  "resolves a shared store-backed token SecretRef during agents.create onboarding (%s)",
  async (location) => {
    setSharedStoreOwnership(location);
    await writeBaseConfig();
    await writeSecretStoreEntry({
      scope: { kind: "team" },
      name: sharedSecretId,
      value: sharedTokenValue,
      kind: "secret",
      updatedBy: "test",
    });
    await upsertAuthProfileAsync({
      profileId,
      credential: { type: "token", provider: "fixture", tokenRef: sharedSecretRef },
    });

    const snapshot = await activateGatewaySnapshot();
    const runtimeConfig = runtimeSnapshot.getRuntimeConfigSnapshot() ?? snapshot.runtimeConfig;
    let resolvedKey: string | undefined;
    mockProbeAuthResolution((apiKey) => {
      resolvedKey = apiKey;
    });

    const prepared = await prepareAgentOnboarding(createGatewayOptions(runtimeConfig), "bot-new", {
      name: "New agent",
      onboarding: true,
    });

    expect(prepared.expectedConfigHash).toBe(snapshot.hash);
    expect(resolvedKey).toBe(sharedTokenValue);
    const botAgentDir = resolveAgentDir(runtimeConfig, "bot-new");
    // The read-only probe must never publish the unpublished agent into global auth snapshots.
    expect(getRuntimeAuthProfileStoreSnapshotCore(botAgentDir)).toBeUndefined();
    // Scoped access must end once the probe returns.
    const postProbeStore = await ensureAuthProfileStoreAsync(botAgentDir, {
      readOnly: true,
      allowKeychainPrompt: false,
      config: runtimeConfig,
    });
    await expect(
      resolveApiKeyForProviderCore({
        cfg: runtimeConfig,
        provider: "fixture",
        ...modelTransport,
        agentDir: botAgentDir,
        store: postProbeStore,
      }),
    ).rejects.toThrow("secret reference was not materialized by the active runtime");
  },
);

it("does not borrow main's private per-agent credential during agents.create onboarding", async () => {
  setSharedStoreOwnership("state-db");
  const cfg = await writeBaseConfig();
  await writeSecretStoreEntry({
    scope: { kind: "team" },
    name: mainPrivateSecretId,
    value: mainPrivateTokenValue,
    kind: "secret",
    updatedBy: "test",
  });
  await updateAuthProfileStoreWithLock({
    agentDir: resolveAgentDir(cfg, "main"),
    sharedStoreWrite: false,
    updater(store) {
      store.profiles[profileId] = {
        type: "token",
        provider: "fixture",
        tokenRef: mainPrivateSecretRef,
      };
      return true;
    },
  });

  const snapshot = await activateGatewaySnapshot();
  const runtimeConfig = runtimeSnapshot.getRuntimeConfigSnapshot() ?? snapshot.runtimeConfig;
  mockProbeAuthResolution();

  await expect(
    prepareAgentOnboarding(createGatewayOptions(runtimeConfig), "bot-new", {
      name: "New agent",
      onboarding: true,
    }),
  ).rejects.toThrow(/No API key found|No credentials found/i);
});

it("uses the shared store SecretRef even when main locally shadows the same profile ID", async () => {
  setSharedStoreOwnership("state-db");
  const cfg = await writeBaseConfig();
  await writeSecretStoreEntry({
    scope: { kind: "team" },
    name: sharedSecretId,
    value: sharedTokenValue,
    kind: "secret",
    updatedBy: "test",
  });
  await writeSecretStoreEntry({
    scope: { kind: "team" },
    name: mainPrivateSecretId,
    value: mainPrivateTokenValue,
    kind: "secret",
    updatedBy: "test",
  });
  await upsertAuthProfileAsync({
    profileId,
    credential: { type: "token", provider: "fixture", tokenRef: sharedSecretRef },
  });
  await updateAuthProfileStoreWithLock({
    agentDir: resolveAgentDir(cfg, "main"),
    sharedStoreWrite: false,
    updater(store) {
      store.profiles[profileId] = {
        type: "token",
        provider: "fixture",
        tokenRef: mainPrivateSecretRef,
      };
      return true;
    },
  });

  const snapshot = await activateGatewaySnapshot();
  const runtimeConfig = runtimeSnapshot.getRuntimeConfigSnapshot() ?? snapshot.runtimeConfig;
  let resolvedKey: string | undefined;
  mockProbeAuthResolution((apiKey) => {
    resolvedKey = apiKey;
  });

  await prepareAgentOnboarding(createGatewayOptions(runtimeConfig), "bot-new", {
    name: "New agent",
    onboarding: true,
  });

  expect(resolvedKey).toBe(sharedTokenValue);
});

it("does not bypass an active degraded shared SecretRef during agents.create onboarding", async () => {
  setSharedStoreOwnership("state-db");
  await writeBaseConfig();
  await upsertAuthProfileAsync({
    profileId,
    credential: { type: "token", provider: "fixture", tokenRef: sharedSecretRef },
  });

  const snapshot = await activateGatewaySnapshot(true);
  const runtimeConfig = runtimeSnapshot.getRuntimeConfigSnapshot() ?? snapshot.runtimeConfig;
  // Writing the secret after startup without reloading must not bypass active runtime degradation.
  await writeSecretStoreEntry({
    scope: { kind: "team" },
    name: sharedSecretId,
    value: sharedTokenValue,
    kind: "secret",
    updatedBy: "test",
  });
  mockProbeAuthResolution();

  await expect(
    prepareAgentOnboarding(createGatewayOptions(runtimeConfig), "bot-new", {
      name: "New agent",
      onboarding: true,
    }),
  ).rejects.toThrow("secret reference was not materialized by the active runtime");
});

it("resolves a shared store-backed api_key SecretRef during agents.create onboarding", async () => {
  setSharedStoreOwnership("state-db");
  await writeBaseConfig({
    auth: { profiles: { [profileId]: { provider: "fixture", mode: "api_key" } } },
  });
  await writeSecretStoreEntry({
    scope: { kind: "team" },
    name: sharedSecretId,
    value: sharedTokenValue,
    kind: "secret",
    updatedBy: "test",
  });
  await upsertAuthProfileAsync({
    profileId,
    credential: { type: "api_key", provider: "fixture", keyRef: sharedSecretRef },
  });

  const snapshot = await activateGatewaySnapshot();
  const runtimeConfig = runtimeSnapshot.getRuntimeConfigSnapshot() ?? snapshot.runtimeConfig;
  let resolvedKey: string | undefined;
  mockProbeAuthResolution((apiKey) => {
    resolvedKey = apiKey;
  });

  await prepareAgentOnboarding(createGatewayOptions(runtimeConfig), "bot-new", {
    name: "New agent",
    onboarding: true,
  });

  expect(resolvedKey).toBe(sharedTokenValue);
});

it("ignores an unselected malformed shadowed shared file SecretRef on another provider", async () => {
  setSharedStoreOwnership("state-db");
  const malformedFilePath = path.join(temp.home, ".openclaw", "malformed-secrets.json");
  await fs.writeFile(malformedFilePath, JSON.stringify({ broken: { nested: true } }), "utf8");
  const cfg = await writeBaseConfig({
    auth: {
      profiles: {
        [profileId]: { provider: "fixture", mode: "token" },
        "other:shadowed": { provider: "other", mode: "api_key" },
      },
    },
    secrets: {
      providers: {
        badfile: { source: "file", path: malformedFilePath, mode: "json" },
      },
    },
  });
  await writeSecretStoreEntry({
    scope: { kind: "team" },
    name: sharedSecretId,
    value: sharedTokenValue,
    kind: "secret",
    updatedBy: "test",
  });
  await upsertAuthProfileAsync({
    profileId,
    credential: { type: "token", provider: "fixture", tokenRef: sharedSecretRef },
  });
  // Shared store has a malformed file ref for an unrelated provider; main shadows it locally.
  await upsertAuthProfileAsync({
    profileId: "other:shadowed",
    credential: {
      type: "api_key",
      provider: "other",
      keyRef: { source: "file", provider: "badfile", id: "/broken" },
    },
  });
  await updateAuthProfileStoreWithLock({
    agentDir: resolveAgentDir(cfg, "main"),
    sharedStoreWrite: false,
    updater(store) {
      store.profiles["other:shadowed"] = {
        type: "api_key",
        provider: "other",
        key: "synthetic-main-local-other-key",
      };
      return true;
    },
  });

  const snapshot = await activateGatewaySnapshot();
  const runtimeConfig = runtimeSnapshot.getRuntimeConfigSnapshot() ?? snapshot.runtimeConfig;
  let resolvedKey: string | undefined;
  mockProbeAuthResolution((apiKey) => {
    resolvedKey = apiKey;
  });

  await prepareAgentOnboarding(createGatewayOptions(runtimeConfig), "bot-new", {
    name: "New agent",
    onboarding: true,
  });

  expect(resolvedKey).toBe(sharedTokenValue);
});
