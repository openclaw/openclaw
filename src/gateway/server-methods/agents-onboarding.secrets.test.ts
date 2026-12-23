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
import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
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
const sharedRef = { source: "store", provider: "default", id: "SHARED_COPILOT_TOKEN" } as const;
const mainPrivateRef = { source: "store", provider: "default", id: "MAIN_PRIVATE_TOKEN" } as const;
const opaqueSecretValue = "${MODEL_KEY}";
const modelTransport = { modelId: "test-model", modelApi: "openai-responses" } as const;

let temp: TempHomeEnv;
let configPath: string;

const writeSecret = (name: string, value: string) =>
  writeSecretStoreEntry({
    scope: { kind: "team" },
    name,
    value,
    kind: "secret",
    updatedBy: "test",
  });

const setSharedStoreLocation = (location: "state-db" | "legacy-main") => {
  writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location });
  noteCommittedSharedAuthStoreOwnership({ location });
};

async function writeBaseConfig(overrides?: Partial<OpenClawConfig>): Promise<OpenClawConfig> {
  const cfg: OpenClawConfig = {
    agents: { defaults: { model: "fixture/test-model" }, entries: { main: {} } },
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
      },
    },
  };
  await fs.writeFile(configPath, JSON.stringify(cfg));
  return cfg;
}

const writeMainLocalProfile = (
  cfg: OpenClawConfig,
  id: string,
  credential: AuthProfileCredential,
) =>
  updateAuthProfileStoreWithLock({
    agentDir: resolveAgentDir(cfg, "main"),
    sharedStoreWrite: false,
    updater(store) {
      store.profiles[id] = credential;
      return true;
    },
  });

async function activateSnapshot(allowUnavailableSecretOwners = false) {
  const snapshot = await readConfigFileSnapshot({ observe: false, pluginValidation: "core-only" });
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
  return {
    snapshot,
    runtimeConfig: runtimeSnapshot.getRuntimeConfigSnapshot() ?? snapshot.runtimeConfig,
  };
}

async function runProbe(runtimeConfig: OpenClawConfig) {
  let resolvedKey: string | undefined;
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
    resolvedKey = auth.apiKey;
    return {
      meta: {
        durationMs: 1,
        finalAssistantVisibleText: "OK",
        executionTrace: { winnerProvider: "fixture", winnerModel: "test-model" },
      },
    };
  });
  const options = {
    req: { type: "req", id: "agents-create", method: "agents.create" },
    params: { name: "New agent", onboarding: true },
    context: { getRuntimeConfig: () => runtimeConfig, isConfigReloadSettled: () => true },
    client: { connect: { client: { mode: "ui" }, scopes: ["operator.admin"] } },
    respond: vi.fn(),
  } as unknown as GatewayRequestHandlerOptions;
  const prepared = await prepareAgentOnboarding(options, "bot-new", {
    name: "New agent",
    onboarding: true,
  });
  return { prepared, resolvedKey };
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

it("borrows opaque shared SecretRef values without publishing or leaking post-probe access", async () => {
  setSharedStoreLocation("state-db");
  await writeBaseConfig();
  await writeSecret(sharedRef.id, opaqueSecretValue);
  await upsertAuthProfileAsync({
    profileId,
    credential: { type: "token", provider: "fixture", tokenRef: sharedRef },
  });

  const { snapshot, runtimeConfig } = await activateSnapshot();
  const { prepared, resolvedKey } = await runProbe(runtimeConfig);
  expect(prepared.expectedConfigHash).toBe(snapshot.hash);
  expect(resolvedKey).toBe(opaqueSecretValue);

  const botAgentDir = resolveAgentDir(runtimeConfig, "bot-new");
  expect(getRuntimeAuthProfileStoreSnapshotCore(botAgentDir)).toBeUndefined();
  const store = await ensureAuthProfileStoreAsync(botAgentDir, {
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
      store,
    }),
  ).rejects.toThrow("secret reference was not materialized by the active runtime");
});

it("does not borrow main's private per-agent credential", async () => {
  setSharedStoreLocation("state-db");
  const cfg = await writeBaseConfig();
  await writeSecret(mainPrivateRef.id, "synthetic-main-private-token");
  await writeMainLocalProfile(cfg, profileId, {
    type: "token",
    provider: "fixture",
    tokenRef: mainPrivateRef,
  });

  const { runtimeConfig } = await activateSnapshot();
  await expect(runProbe(runtimeConfig)).rejects.toThrow(/No API key found|No credentials found/i);
});

it("materializes opaque shared SecretRef values when main locally shadows the profile", async () => {
  setSharedStoreLocation("state-db");
  const cfg = await writeBaseConfig();
  await writeSecret(sharedRef.id, opaqueSecretValue);
  await writeSecret(mainPrivateRef.id, "synthetic-main-private-token");
  await upsertAuthProfileAsync({
    profileId,
    credential: { type: "token", provider: "fixture", tokenRef: sharedRef },
  });
  await writeMainLocalProfile(cfg, profileId, {
    type: "token",
    provider: "fixture",
    tokenRef: mainPrivateRef,
  });

  const { runtimeConfig } = await activateSnapshot();
  const { resolvedKey } = await runProbe(runtimeConfig);
  expect(resolvedKey).toBe(opaqueSecretValue);
});

it("does not bypass an active degraded shared SecretRef", async () => {
  setSharedStoreLocation("state-db");
  await writeBaseConfig();
  await upsertAuthProfileAsync({
    profileId,
    credential: { type: "token", provider: "fixture", tokenRef: sharedRef },
  });

  const { runtimeConfig } = await activateSnapshot(true);
  await writeSecret(sharedRef.id, "synthetic-late-token");
  await expect(runProbe(runtimeConfig)).rejects.toThrow(
    "secret reference was not materialized by the active runtime",
  );
});

it("ignores an unselected malformed shadowed shared file SecretRef on another provider", async () => {
  setSharedStoreLocation("state-db");
  const malformedFilePath = path.join(temp.home, ".openclaw", "malformed-secrets.json");
  await fs.writeFile(malformedFilePath, JSON.stringify({ broken: { nested: true } }), "utf8");
  const cfg = await writeBaseConfig({
    auth: {
      profiles: {
        [profileId]: { provider: "fixture", mode: "token" },
        "other:shadowed": { provider: "other", mode: "api_key" },
      },
    },
    secrets: { providers: { badfile: { source: "file", path: malformedFilePath, mode: "json" } } },
  });
  await writeSecret(sharedRef.id, "synthetic-shared-token");
  await upsertAuthProfileAsync({
    profileId,
    credential: { type: "token", provider: "fixture", tokenRef: sharedRef },
  });
  await upsertAuthProfileAsync({
    profileId: "other:shadowed",
    credential: {
      type: "api_key",
      provider: "other",
      keyRef: { source: "file", provider: "badfile", id: "/broken" },
    },
  });
  await writeMainLocalProfile(cfg, "other:shadowed", {
    type: "api_key",
    provider: "other",
    key: "synthetic-main-local-other-key",
  });

  const { runtimeConfig } = await activateSnapshot();
  const { resolvedKey } = await runProbe(runtimeConfig);
  expect(resolvedKey).toBe("synthetic-shared-token");
});
