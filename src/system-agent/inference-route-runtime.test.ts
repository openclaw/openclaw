import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, assert, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { resolveAgentDir } from "../agents/agent-scope.js";
import {
  AuthProfileMigrationRequiredError,
  clearAuthProfileMigrationDiagnostics,
  markAuthProfileMigrationRequired,
} from "../agents/auth-profiles/legacy-source-diagnostic.js";
import { upsertAuthProfile } from "../agents/auth-profiles/profiles.js";
import { setRuntimeAuthProfileStoreSnapshot } from "../agents/auth-profiles/runtime-snapshots.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles/store-runtime.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { runEmbeddedAgent as runEmbeddedAgentOwner } from "../agents/embedded-agent.js";
import { fingerprintResolvedProviderAuth } from "../agents/execution-auth-binding.js";
import { resolveManagedSecretRefRuntimeProviderAuth } from "../agents/model-auth-runtime-config.js";
import { resolveApiKeyForProviderCore } from "../agents/model-auth.js";
import { runSystemAgentWithInference } from "../commands/system-agent-with-inference.js";
import { mutateConfigFile, readConfigFileSnapshot } from "../config/config.js";
import * as configModule from "../config/config.js";
import { cloneConfigWithResolutionFacts } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildCatalogModel } from "../plugin-sdk/provider-catalog.test-support.js";
import { createNonExitingRuntime } from "../runtime.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../secrets/runtime-state.js";
import {
  activateSecretsRuntimeSnapshotWithSource,
  clearSecretsRuntimeSnapshot,
  prepareSecretsRuntimeSnapshot,
} from "../secrets/runtime.js";
import { looksLikeSecretSentinel } from "../secrets/sentinel.js";
import { writeSecretStoreEntry } from "../secrets/store/secret-store.js";
import { createTempHomeEnv, type TempHomeEnv } from "../test-utils/temp-home.js";
import { verifySystemAgentInferenceWithFallback } from "./inference-fallback.js";
import {
  resolveSystemAgentConfiguredRouteFromConfig,
  type SystemAgentConfiguredRoute,
} from "./inference-route.js";
import { executeSystemAgentOperation } from "./operations.js";
import { createSystemAgentOverviewFixture } from "./overview.fixture.test-support.js";
import { applySystemAgentSetup } from "./setup-apply.js";
import { activateSetupInference } from "./setup-inference-activate.js";
import { completeSetupInference } from "./setup-inference-completion.js";
import { verifySetupInference, verifySetupInferenceConfig } from "./setup-inference-turn.js";
import * as setupInference from "./setup-inference.js";
import { runSystemAgent } from "./system-agent.js";
import {
  createSystemAgentVerifiedInferenceBinding,
  resolveSystemAgentVerifiedInferenceRoute,
} from "./verified-inference.js";

// mock-isolation: The setup entrypoint exercises real route/auth owners, never a live model.
vi.mock("../agents/embedded-agent.js", () => ({ runEmbeddedAgent: vi.fn() }));
// mock-isolation: These tests stop at the setup gate; the chat session after it is out of scope.
vi.mock("./system-agent.js", () => ({ runSystemAgent: vi.fn() }));
vi.mock("../cli/one-shot-exit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cli/one-shot-exit.js")>()),
  // A real one-shot exit would end the test worker.
  requestExitAfterOneShotOutput: vi.fn(() => true),
}));
vi.mock("./setup-apply.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./setup-apply.js")>()),
  applySystemAgentSetup: vi.fn(),
}));

const key = "synthetic-setup-test-key";
const secretRef = { source: "store", provider: "default", id: "SETUP_TEST_KEY" } as const;
const modelTransport = { modelId: "test-model", modelApi: "openai-responses" } as const;
const probeResult = {
  meta: {
    durationMs: 1,
    finalAssistantVisibleText: "OK",
    executionTrace: { winnerProvider: "fixture", winnerModel: "test-model" },
  },
};
const readConfigFileSnapshotOwner = readConfigFileSnapshot;
const readSnapshot = () =>
  readConfigFileSnapshotOwner({ observe: false, pluginValidation: "core-only" });
let temp: TempHomeEnv;
let configPath: string;

async function configuredRoute(
  snapshot: Awaited<ReturnType<typeof readSnapshot>>,
  config = snapshot.runtimeConfig,
) {
  const route = await resolveSystemAgentConfiguredRouteFromConfig(
    config,
    "main",
    { pluginMetadataPlugins: [] },
    snapshot,
  );
  expect(route).not.toBeNull();
  return route!;
}

function directAuth(
  route: { runConfig: OpenClawConfig | undefined; agentDir?: string },
  store: AuthProfileStore = { version: 1, profiles: {} },
  allowAuthProfileFallback = false,
) {
  return resolveApiKeyForProviderCore({
    cfg: route.runConfig,
    provider: "fixture",
    ...modelTransport,
    agentDir: route.agentDir,
    store,
    allowAuthProfileFallback,
    secretSentinels: true,
  });
}

function bindRoute(
  route: SystemAgentConfiguredRoute,
  authFingerprint: string | undefined,
  authProfileId?: string,
) {
  return createSystemAgentVerifiedInferenceBinding({
    configuredRoute: route,
    executionRoute: route,
    auth: {
      agentHarnessId: "openclaw",
      ...modelTransport,
      authFingerprint,
      ...(authProfileId ? { authProfileId } : {}),
    },
  });
}

async function readRuntime() {
  const snapshot = await readSnapshot();
  expect(snapshot.valid, JSON.stringify(snapshot.issues)).toBe(true);
  return snapshot.runtimeConfig ?? snapshot.config;
}

const saveConfig = (config: OpenClawConfig) => fs.writeFile(configPath, JSON.stringify(config));

async function activate() {
  const snapshot = await readSnapshot();
  expect(snapshot.valid, JSON.stringify(snapshot.issues)).toBe(true);
  activateSecretsRuntimeSnapshotWithSource(
    await prepareSecretsRuntimeSnapshot({
      config: snapshot.runtimeConfig,
      env: process.env,
      includeAuthStoreRefs: false,
      manifestRegistry: { plugins: [] },
      loadablePluginOrigins: new Map(),
    }),
    snapshot.sourceConfig,
  );
}

function storeKey(value: string) {
  return writeSecretStoreEntry({
    scope: { kind: "team" },
    name: secretRef.id,
    value,
    kind: "secret",
    allowedHosts: ["provider.example"],
    updatedBy: "test",
  });
}

beforeEach(async () => {
  temp = await createTempHomeEnv("openclaw-setup-runtime-");
  configPath = path.join(temp.home, ".openclaw", "openclaw.json");
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  vi.stubEnv("OPENCLAW_SECRET_SENTINELS", "1");
  const config: OpenClawConfig = {
    plugins: { enabled: false },
    agents: {
      defaults: { model: "fixture/test-model" },
      entries: { main: { workspace: path.join(temp.home, "workspace") } },
    },
    models: {
      providers: {
        fixture: {
          api: "openai-responses",
          baseUrl: "https://provider.example/v1",
          apiKey: secretRef,
          models: [buildCatalogModel("test-model")],
        },
      },
    },
  };
  await saveConfig(config);
  await storeKey(key);
  await activate();
  const reader = vi.spyOn(configModule, "readConfigFileSnapshot").mockImplementation(readSnapshot);
  onTestFinished(() => reader.mockRestore());
});

afterEach(async () => {
  vi.mocked(runEmbeddedAgentOwner).mockReset();
  vi.mocked(runSystemAgent).mockReset();
  vi.mocked(applySystemAgentSetup).mockReset();
  clearAuthProfileMigrationDiagnostics();
  clearSecretsRuntimeSnapshot();
  vi.unstubAllEnvs();
  await temp?.restore();
});

it.each(
  (["utility-only", "primary success"] as const).flatMap((scenario) =>
    (["verify", "complete"] as const).map((entrypoint) => ({ scenario, entrypoint })),
  ),
)(
  "$entrypoint checks an uncreated agent's inherited primary without creating it: $scenario",
  async ({ scenario, entrypoint }) => {
    const agentId = "bot-00000000-0000-4000-8000-000000000001";
    const config = (await readSnapshot()).sourceConfig;
    config.meta = { ...config.meta, migrations: { utilityModelSeparation: true } };
    const defaults = config.agents?.defaults;
    const existingAgent = config.agents?.entries?.main;
    assert(defaults && existingAgent);
    defaults.utilityModel = "fixture/test-model";
    if (scenario === "utility-only") {
      delete defaults.model;
    }
    // An existing agent's override must not qualify the candidate's inherited route.
    existingAgent.model = "fixture/existing-agent-model";
    await saveConfig(config);
    await activate();
    const before = await fs.readFile(configPath, "utf8");
    const runEmbeddedAgent = vi.fn<typeof runEmbeddedAgentOwner>(async (params) => {
      expect(params).toMatchObject({
        agentId,
        model: "test-model",
        agentDir: resolveAgentDir(config, agentId),
      });
      assert(params.config);
      expect(params.config.agents?.entries?.[agentId]).toEqual({});
      const auth = await directAuth({ runConfig: params.config, agentDir: params.agentDir });
      expect(looksLikeSecretSentinel(auth.apiKey ?? "")).toBe(true);
      expect(await fs.readFile(configPath, "utf8")).toBe(before);
      return probeResult;
    });
    vi.mocked(runEmbeddedAgentOwner).mockImplementation(runEmbeddedAgent);
    const request = {
      agentId,
      modelTarget: "primary" as const,
      runtime: createNonExitingRuntime(),
      deps: {
        readConfigFileSnapshot: readSnapshot,
      },
    };
    const result =
      entrypoint === "verify"
        ? await verifySetupInference(request)
        : await completeSetupInference({
            ...request,
            prompt: "Ask for your name.",
          });

    expect(result).toMatchObject(
      scenario === "primary success"
        ? { ok: true, modelRef: "fixture/test-model" }
        : { ok: false, status: "unavailable", error: expect.stringContaining("No primary model") },
    );
    expect(runEmbeddedAgent).toHaveBeenCalledTimes(scenario === "primary success" ? 1 : 0);
    expect(await fs.readFile(configPath, "utf8")).toBe(before);
    expect((await readSnapshot()).sourceConfig.agents?.entries).not.toHaveProperty(agentId);
    await expect(fs.stat(path.dirname(resolveAgentDir(config, agentId)))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it.each(["fixture", "unrelated"])(
  "scopes verified setup binding to its selected provider when %s requires migration",
  async (affectedProvider) => {
    const cfg = (await readSnapshot()).sourceConfig;
    const profileId = "fixture:selected";
    const credential = { type: "api_key" as const, provider: "fixture", key };
    const agentDir = resolveAgentDir(cfg, "main");
    upsertAuthProfile({ agentDir, profileId, credential });
    setRuntimeAuthProfileStoreSnapshot(
      { version: 1, profiles: { [profileId]: credential } },
      agentDir,
    );
    cfg.agents!.defaults!.model = `fixture/test-model@${profileId}`;
    cfg.auth = { profiles: { [profileId]: { provider: "fixture", mode: "api_key" } } };
    const provider = cfg.models?.providers?.fixture;
    assert(provider);
    delete provider.apiKey;
    await saveConfig(cfg);
    const snapshot = await readSnapshot();
    const route = await configuredRoute(snapshot);
    const auth = await resolveApiKeyForProviderCore({
      provider: "fixture",
      cfg: route!.runConfig,
      agentDir,
      profileId,
      lockedProfile: true,
      ...modelTransport,
      secretSentinels: true,
    });
    const legacyPath = path.join(temp.home, "migration-source.json");
    await fs.writeFile(
      legacyPath,
      JSON.stringify({
        profiles: {
          legacy: { type: "api_key", provider: affectedProvider, key: "synthetic-legacy-key" },
        },
      }),
    );
    markAuthProfileMigrationRequired(
      agentDir,
      new AuthProfileMigrationRequiredError({
        agentDir,
        sources: [{ kind: "auth-profiles", path: legacyPath }],
        affectedProviders: [affectedProvider],
      }),
    );
    const binding = bindRoute(route, fingerprintResolvedProviderAuth(auth), profileId);
    if (affectedProvider === "fixture") {
      await expect(binding).rejects.toMatchObject({ code: "AUTH_PROFILE_MIGRATION_REQUIRED" });
    } else {
      await expect(binding).resolves.toMatchObject({ auth: { authProfileId: profileId } });
    }
  },
);

it("keeps a staged replacement credential authoritative after provider normalization", async () => {
  const providerKey = " Fixture ";
  const sourceConfig = (await readSnapshot()).sourceConfig;
  const originalProvider = sourceConfig.models!.providers!.fixture;
  assert(originalProvider);
  delete sourceConfig.models!.providers!.fixture;
  sourceConfig.models!.providers![providerKey] = originalProvider;
  await saveConfig(sourceConfig);
  await activate();
  const snapshot = await readSnapshot();
  // Same-route credential repair: the unsaved candidate, not disk, owns the new key.
  const candidate = cloneConfigWithResolutionFacts(snapshot.runtimeConfig);
  const provider = candidate.models?.providers?.[providerKey];
  assert(provider);
  provider.apiKey = "synthetic-replacement-key";
  const candidateRoute = await configuredRoute(snapshot, candidate);
  const replacementAuth = await directAuth(candidateRoute);
  const probeFingerprint = fingerprintResolvedProviderAuth(replacementAuth);
  expect(probeFingerprint).toBeDefined();
  const binding = await bindRoute(candidateRoute, probeFingerprint);
  expect(binding.auth.authFingerprint).toBe(probeFingerprint);
  expect((await readRuntime()).models?.providers?.[providerKey]?.apiKey).toEqual(secretRef);
});

it.each([
  ["protected key", "verify", false, false],
  ["key rotated during probe", "verify", true, false],
  ["staged reference rotated during probe", "candidate", true, false],
  ["existing-model activation rotated during probe", "activate", true, false],
  ["alternate profile available", "verify", false, true],
  ["completion", "complete", false, false],
  ["existing-model activation", "activate", false, false],
  ["non-default fallback owner", "fallback", false, false],
] as const)(
  "verifies the actual setup entrypoint: %s",
  async (_label, entrypoint, rotateBeforeBinding, alternateProfile) => {
    if (entrypoint === "fallback") {
      const config = (await readSnapshot()).sourceConfig;
      config.agents!.ownership = "explicit";
      config.agents!.defaults!.systemAgent = { agentId: "main" };
      config.agents!.entries!.engineering = {
        model: "fixture/test-model",
        params: { temperature: 0.1 },
      };
      await saveConfig(config);
      await activate();
      expect((await readRuntime()).agents?.entries).toHaveProperty("engineering");
    }
    if (alternateProfile) {
      upsertAuthProfile({
        agentDir: resolveAgentDir(await readRuntime(), "main"),
        profileId: "fixture:alternate",
        credential: { type: "api_key", provider: "fixture", key: "synthetic-alternate-key" },
      });
    }
    const runEmbeddedAgent = vi.fn<typeof runEmbeddedAgentOwner>(async (params) => {
      // Honor the probe's fallback policy at the real credential resolver boundary.
      const store = ensureAuthProfileStore(params.agentDir);
      expect(params.allowAuthProfileFallback).toBe(false);
      const auth = await directAuth(
        { runConfig: params.config, agentDir: params.agentDir },
        store,
        params.allowAuthProfileFallback,
      );
      expect(looksLikeSecretSentinel(auth.apiKey ?? "")).toBe(true);
      params.onSuccessfulAuthBinding?.({
        agentHarnessId: "openclaw",
        ...modelTransport,
        authFingerprint: fingerprintResolvedProviderAuth(auth),
      });
      if (rotateBeforeBinding) {
        await storeKey("synthetic-rotated-key");
        await activate();
      }
      return probeResult;
    });
    const runtime = createNonExitingRuntime();
    vi.mocked(runEmbeddedAgentOwner).mockImplementation(runEmbeddedAgent);
    const attemptedOwners: Array<string | undefined> = [];
    if (entrypoint === "fallback") {
      const verify = vi
        .spyOn(setupInference, "verifySetupInference")
        .mockImplementation(async (params) => {
          attemptedOwners.push(params.agentId);
          return params.agentId === "main"
            ? { ok: false, status: "auth", error: "Primary owner unavailable" }
            : verifySetupInference({ ...params, bindSession: true });
        });
      onTestFinished(() => verify.mockRestore());
    }
    const boundVerification =
      entrypoint === "verify"
        ? await verifySetupInference({ agentId: "main", bindSession: true, runtime })
        : entrypoint === "fallback"
          ? await verifySystemAgentInferenceWithFallback({
              runtime,
            })
          : undefined;
    const result =
      boundVerification ??
      (entrypoint === "candidate"
        ? await verifySetupInferenceConfig({
            config: (await readSnapshot()).sourceConfig,
            requireExecutionOwner: true,
            runtime,
          })
        : entrypoint === "complete"
          ? await completeSetupInference({ prompt: "Reply with OK", runtime })
          : await activateSetupInference({
              kind: "existing-model",
              surface: "gateway",
              runtime,
            }));
    expect(result.ok, result.ok ? undefined : result.error).toBe(!rotateBeforeBinding);
    expect(runEmbeddedAgent).toHaveBeenCalledOnce();
    if (boundVerification?.ok) {
      const { binding } = boundVerification;
      expect(await resolveSystemAgentVerifiedInferenceRoute(binding)).not.toBeNull();
      if (entrypoint === "verify" && !alternateProfile) {
        const snapshot = await readSnapshot();
        expect(snapshot.runtimeConfig).not.toEqual(snapshot.sourceConfig);
        expect(snapshot.sourceConfig.agents?.defaults?.maxConcurrent).toBeUndefined();
        expect(binding.execution.runConfig.agents?.entries).toHaveProperty("openclaw");
        expect(binding.execution.runConfig.agents?.defaults?.maxConcurrent).toBeGreaterThan(0);
        expect(
          resolveManagedSecretRefRuntimeProviderAuth({
            cfg: binding.execution.runConfig,
            provider: "fixture",
          })?.apiKey,
        ).toBe(key);
        expect(JSON.stringify(binding.executionFingerprint)).not.toContain(key);
        expect(await fs.readFile(configPath, "utf8")).not.toContain(key);
        await storeKey("synthetic-rotated-key");
        await activate();
        expect(await resolveSystemAgentVerifiedInferenceRoute(binding)).toBeNull();
      }
      if (entrypoint === "fallback") {
        expect(attemptedOwners).toEqual(["main", "engineering"]);
        expect(boundVerification.binding.execution.agentId).toBe("engineering");
        expect(
          boundVerification.binding.execution.runConfig.agents?.entries?.openclaw?.params,
        ).toEqual({
          temperature: 0.1,
        });
      }
    } else if (!result.ok) {
      expect(result.error).toContain("owner changed");
    }
    expect((await readRuntime()).models?.providers?.fixture?.apiKey).toEqual(secretRef);
  },
);

it.each(["activate", "verify"] as const)(
  "uses an already configured store-backed token profile: %s",
  async (entrypoint) => {
    const cfg = (await readSnapshot()).sourceConfig;
    const profileId = "fixture:setup-00000000-0000-4000-8000-000000000001";
    const agentDir = resolveAgentDir(cfg, "main");
    upsertAuthProfile({
      agentDir,
      profileId,
      credential: { type: "token", provider: "fixture", tokenRef: secretRef },
    });
    cfg.agents!.defaults!.model = `fixture/test-model@${profileId}`;
    cfg.auth = { profiles: { [profileId]: { provider: "fixture", mode: "token" } } };
    delete cfg.models!.providers!.fixture!.apiKey;
    await saveConfig(cfg);
    // Gateway startup materializes agent auth-store refs into the active runtime.
    const snapshot = await readSnapshot();
    activateSecretsRuntimeSnapshotWithSource(
      await prepareSecretsRuntimeSnapshot({
        config: snapshot.runtimeConfig,
        env: process.env,
        agentDirs: [agentDir],
        manifestRegistry: { plugins: [] },
        loadablePluginOrigins: new Map(),
      }),
      snapshot.sourceConfig,
    );
    vi.mocked(runEmbeddedAgentOwner).mockImplementation(async (params) => {
      expect(params.authProfileId).toBe(profileId);
      const auth = await resolveApiKeyForProviderCore({
        cfg: params.config,
        provider: "fixture",
        ...modelTransport,
        agentDir: params.agentDir,
        store: ensureAuthProfileStore(params.agentDir),
        profileId,
        lockedProfile: true,
        secretSentinels: true,
      });
      params.onSuccessfulAuthBinding?.({
        agentHarnessId: "openclaw",
        ...modelTransport,
        authProfileId: profileId,
        authFingerprint: fingerprintResolvedProviderAuth(auth),
      });
      return probeResult;
    });
    const runtime = createNonExitingRuntime();
    const result =
      entrypoint === "verify"
        ? await verifySetupInference({ agentId: "main", runtime })
        : await activateSetupInference({ kind: "existing-model", surface: "gateway", runtime });
    expect(result.ok, result.ok ? undefined : result.error).toBe(true);
  },
);

it.each([
  { field: "destination", saved: false },
  { field: "destination", saved: true },
  { field: "reference", saved: false },
  { field: "reference", saved: true },
  { field: "inactive runtime", saved: false },
])(
  "does not lend the active key after changing $field (saved: $saved)",
  async ({ field, saved }) => {
    if (field === "inactive runtime") {
      clearSecretsRuntimeSnapshot();
    }
    let snapshot = await readSnapshot();
    let candidate = cloneConfigWithResolutionFacts(snapshot.runtimeConfig);
    const provider = candidate.models?.providers?.fixture;
    assert(provider);
    const expectedRef = field === "reference" ? { ...secretRef, id: "OTHER_KEY" } : secretRef;
    provider.apiKey = expectedRef;
    if (field === "destination") {
      provider.baseUrl = "https://other.example/v1";
    }
    if (saved) {
      await saveConfig(candidate);
      snapshot = await readSnapshot();
      candidate = snapshot.runtimeConfig;
    }
    if (field === "inactive runtime") {
      candidate = snapshot.runtimeConfig;
    }
    // A fresh read not activated yet cannot reuse the old owner's credentials.
    const route = await configuredRoute(snapshot, candidate);
    expect(route.runConfig.agents?.defaults?.maxConcurrent).toBeGreaterThan(0);
    expect(
      resolveManagedSecretRefRuntimeProviderAuth({ cfg: route!.runConfig, provider: "fixture" }),
    ).toBeUndefined();
    expect(route!.runConfig.models?.providers?.fixture?.apiKey).toEqual(expectedRef);
  },
);

/** A probe that succeeds only when the route carries the provider's resolved SecretRef key. */
const probeWithSecretRefKey: typeof runEmbeddedAgentOwner = async (params) => {
  const auth = await directAuth({ runConfig: params.config, agentDir: params.agentDir });
  expect(looksLikeSecretSentinel(auth.apiKey ?? "")).toBe(true);
  params.onSuccessfulAuthBinding?.({
    agentHarnessId: "openclaw",
    ...modelTransport,
    authFingerprint: fingerprintResolvedProviderAuth(auth),
  });
  return probeResult;
};

it.each(["only the provider key", "an unrelated broken skill key"])(
  "standalone setup verifies a SecretRef provider key with %s",
  async (scenario) => {
    if (scenario === "an unrelated broken skill key") {
      const cfg = (await readSnapshot()).sourceConfig;
      cfg.skills = {
        entries: { weather: { apiKey: { ...secretRef, id: "MISSING_SKILL_KEY" } } },
      } as OpenClawConfig["skills"];
      await saveConfig(cfg);
    }
    // A standalone command starts without any published runtime.
    clearSecretsRuntimeSnapshot();
    vi.mocked(runEmbeddedAgentOwner).mockImplementation(probeWithSecretRefKey);
    const runtime = createNonExitingRuntime();
    const error = vi.spyOn(runtime, "error");

    await runSystemAgentWithInference({ message: "status" }, runtime);

    expect(error).not.toHaveBeenCalled();
    expect(vi.mocked(runSystemAgent)).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(await fs.readFile(configPath, "utf8")) as OpenClawConfig;
    expect(saved.models?.providers?.fixture?.apiKey).toEqual(secretRef);
  },
);

it("keeps a running owner's published secrets when setup starts", async () => {
  vi.mocked(runEmbeddedAgentOwner).mockImplementation(probeWithSecretRefKey);
  const published = getActiveSecretsRuntimeConfigSnapshot()?.config;

  await runSystemAgentWithInference({ message: "status" }, createNonExitingRuntime());

  expect(vi.mocked(runSystemAgent)).toHaveBeenCalledTimes(1);
  expect(getActiveSecretsRuntimeConfigSnapshot()?.config).toBe(published);
});

it("approved setup's live check uses the published SecretRef key", async () => {
  vi.mocked(runEmbeddedAgentOwner).mockImplementation(probeWithSecretRefKey);
  vi.mocked(applySystemAgentSetup).mockRejectedValue(new Error("setup apply reached"));

  await expect(
    executeSystemAgentOperation(
      { kind: "setup", workspace: path.join(temp.home, "workspace") },
      createNonExitingRuntime(),
      {
        approved: true,
        deps: {
          setupSurface: "gateway",
          loadOverview: async () =>
            createSystemAgentOverviewFixture({ defaultModel: "fixture/test-model" }),
        },
      },
    ),
  ).rejects.toThrow("setup apply reached");
  const route = vi.mocked(applySystemAgentSetup).mock.calls[0]?.[0].expectedInferenceRoute;
  expect(route?.route?.modelLabel).toBe("fixture/test-model");
  // The verified route projection keeps the reference, never resolved key bytes.
  expect(JSON.stringify(route)).not.toContain(key);
});

it("standalone setup keeps a plain provider key working beside a fail-closed Gateway ref", async () => {
  const cfg = (await readSnapshot()).sourceConfig;
  cfg.models!.providers!.fixture!.apiKey = key;
  // Only the Gateway service environment resolves this token; preparing it fails closed here.
  cfg.gateway = {
    mode: "local",
    auth: { mode: "token", token: { source: "env", provider: "default", id: "ABSENT_GW_TOKEN" } },
  };
  await saveConfig(cfg);
  clearSecretsRuntimeSnapshot();
  vi.mocked(runEmbeddedAgentOwner).mockImplementation(async (params) => {
    const auth = await directAuth({ runConfig: params.config, agentDir: params.agentDir });
    params.onSuccessfulAuthBinding?.({
      agentHarnessId: "openclaw",
      ...modelTransport,
      authFingerprint: fingerprintResolvedProviderAuth(auth),
    });
    return probeResult;
  });
  const runtime = createNonExitingRuntime();
  const error = vi.spyOn(runtime, "error");

  await runSystemAgentWithInference({ message: "status" }, runtime);

  expect(error).not.toHaveBeenCalled();
  expect(vi.mocked(runSystemAgent)).toHaveBeenCalledTimes(1);
});

it("standalone setup still verifies the SecretRef key after a session config write", async () => {
  clearSecretsRuntimeSnapshot();
  vi.mocked(runEmbeddedAgentOwner).mockImplementation(probeWithSecretRefKey);
  await runSystemAgentWithInference({ message: "status" }, createNonExitingRuntime());

  await mutateConfigFile({
    base: "source",
    mutate: (draft) => {
      draft.agents!.entries!.main!.name = "Main";
    },
  });

  await expect(verifySetupInference({ runtime: createNonExitingRuntime() })).resolves.toMatchObject(
    { ok: true, modelRef: "fixture/test-model" },
  );
  const saved = JSON.parse(await fs.readFile(configPath, "utf8")) as OpenClawConfig;
  expect(saved.models?.providers?.fixture?.apiKey).toEqual(secretRef);
});
