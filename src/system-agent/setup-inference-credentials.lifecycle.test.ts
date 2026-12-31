import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import {
  getRuntimeAuthProfileStoreCredentialsRevision,
  setRuntimeAuthProfileStoreSnapshot,
} from "../agents/auth-profiles/runtime-snapshots.js";
import {
  loadAuthProfileStoreWithoutExternalProfiles,
  loadAuthProfileStoreWithoutExternalProfilesAsync,
  updateAuthProfileStoreWithLock,
} from "../agents/auth-profiles/store-runtime.js";
import {
  captureAuthProfileStorePersistenceSnapshot,
  resolvePersistedAuthProfileOwnerAgentDir,
} from "../agents/auth-profiles/store.js";
import type { AuthProfileCredential } from "../agents/auth-profiles/types.js";
import { resolveModelRuntimePolicy } from "../agents/model-runtime-policy.js";
import type * as OnboardingPluginInstall from "../commands/onboarding-plugin-install.js";
import { readConfigFileSnapshot } from "../config/config.js";
import {
  registerConfigWriteListener,
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../config/io.js";
import { resolveAgentModelPrimaryValue } from "../config/model-input.js";
import { getRuntimeConfigWriteApplication } from "../config/runtime-write-application.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { whenAdmittedWizardSessionSettled } from "../gateway/server-methods/setup-admission.js";
import * as setupExecution from "../gateway/server-methods/system-agent-execution.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import * as providerChoices from "../plugins/provider-auth-choices.js";
import { createNonExitingRuntime } from "../runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import { closeOpenClawAgentDatabasesForTest } from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { WizardCancelledError, WizardNavigationError } from "../wizard/prompts.js";
import { activateSetupInference } from "./setup-inference-activate.js";
import {
  fixture,
  modelRef,
  setupLoginSession,
  setupMuseProvider,
  tempDirs,
} from "./setup-inference-activate.test-support.js";
import {
  activateSavedSetupCredential,
  type SetupCredentialActivationReceipt,
} from "./setup-inference-credential-access.js";
import {
  stageProviderAuthCandidate,
  stageProviderAutoCandidate,
} from "./setup-inference-credentials.js";
import { withSetupProviderAuthMethod } from "./setup-provider-method.js";

const installRuntime = vi.hoisted(() =>
  vi.fn<typeof OnboardingPluginInstall.ensureOnboardingPluginInstalled>(),
);
vi.mock("../commands/onboarding-plugin-install.js", async (importOriginal) => ({
  ...(await importOriginal<typeof OnboardingPluginInstall>()),
  ensureOnboardingPluginInstalled: installRuntime,
}));

afterEach(async () => {
  closeOpenClawAgentDatabasesForTest();
  await closeOpenClawStateDatabaseAsync();
  closeOpenClawStateDatabaseForTest();
  tempDirs.cleanup();
  clearPluginMetadataLifecycleCaches();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("setup inference credential provider lifetime", () => {
  it("uses the bundled provider without persisting its default enablement", async () => {
    await withOpenClawTestState({ label: "setup-provider-default" }, async (state) => {
      const id = "setup-default-provider";
      const dir = `bundled-fixture/${id}`;
      await state.writeJson(dir + "/package.json", {
        name: id,
        version: "1.0.0",
        openclaw: { extensions: ["./index.cjs"] },
      });
      await state.writeJson(dir + "/openclaw.plugin.json", {
        id,
        enabledByDefault: true,
        providers: [id],
        configSchema: { type: "object", properties: {} },
      });
      await state.writeText(
        dir + "/index.cjs",
        `module.exports = { register(api) {
        api.registerProvider({ id: "setup-default-provider", label: "Setup fixture", auth: [{
          id: "key", label: "API key", kind: "api_key", run: async () => ({ profiles: [] }),
        }] });
      } };`,
      );
      vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", state.statePath("bundled-fixture"));
      try {
        const run = (cfg: OpenClawConfig) =>
          withSetupProviderAuthMethod(
            {
              cfg,
              workspace: state.workspaceDir,
              choice: {
                pluginId: id,
                providerId: id,
                methodId: "key",
                choiceId: "fixture-key",
                choiceLabel: "Setup fixture",
              },
            },
            ({ config, provider, method }) => ({
              config,
              providerId: provider.id,
              methodId: method.id,
            }),
          );
        const cfg = { plugins: { slots: { memory: "none" } } };
        expect(await run(cfg)).toEqual({ config: cfg, providerId: id, methodId: "key" });
        const disabled = { plugins: { ...cfg.plugins, entries: { [id]: { enabled: false } } } };
        expect(await run(disabled)).toEqual({
          config: { plugins: { ...cfg.plugins, entries: { [id]: { enabled: true } } } },
          providerId: id,
          methodId: "key",
        });
      } finally {
        clearPluginMetadataLifecycleCaches();
        vi.unstubAllEnvs();
      }
    });
  });

  it("tells guided setup the target agent and reuses the model that its sign-in returned", async () => {
    await withOpenClawTestState({ label: "setup-provider-guided-context" }, async (state) => {
      const id = "guided-context";
      const pluginDir = state.path(id);
      const pluginPath = path.relative(state.stateDir, pluginDir);
      await state.writeJson(`${pluginPath}/package.json`, {
        name: `@example/${id}`,
        version: "1.0.0",
        type: "commonjs",
        openclaw: { extensions: ["./index.cjs"], setupEntry: "./index.cjs" },
      });
      await state.writeJson(`${pluginPath}/openclaw.plugin.json`, {
        id,
        providers: [id],
        configSchema: { type: "object", properties: {} },
        setup: { requiresRuntime: true, providers: [{ id }] },
        providerAuthChoices: [
          {
            provider: id,
            method: "local",
            choiceId: id,
            choiceLabel: "Guided context",
            appGuidedDiscovery: true,
          },
        ],
      });
      await state.writeText(
        `${pluginPath}/index.cjs`,
        `module.exports = { id: ${JSON.stringify(id)}, register(api) {
          const seen = (ctx) => { throw new Error(JSON.stringify({
            agentId: ctx.agentId, modelRef: ctx.modelRef,
          })); };
          api.registerProvider({ id: ${JSON.stringify(id)}, label: "Guided context", auth: [{
            id: "local", label: "Local", kind: "custom", wizard: { choiceId: ${JSON.stringify(id)} },
            run: async (ctx) => ({
              profiles: [{ profileId: "guided-context:default", credential: {
                type: "api_key", provider: "guided-context", key: ctx.agentId + "-key",
              } }],
              ...(ctx.agentId === "ready" ? { defaultModel: "guided-context/ready" } : {}),
            }),
            appGuidedSetup: {
              detect: async (ctx) => ({ modelRef: "guided-context/" + ctx.agentId }), prepare: async (ctx) => seen(ctx) },
          }] });
        } };`,
      );
      const cfg: OpenClawConfig = {
        plugins: {
          allow: [id],
          load: { paths: [pluginDir] },
          entries: { [id]: { enabled: true } },
          slots: { memory: "none" },
        },
      };
      await state.writeConfig(cfg);
      const context = {
        cfg,
        snapshot: await readConfigFileSnapshot(),
        routeAgentId: "helper",
        workspace: state.workspaceDir,
        agentDir: state.agentDir(),
        effects: { credentialsSaved: false, configPersisted: false },
        beforePersistentEffect: async () => {},
      };
      const shared = { surface: "gateway" as const, runtime: createNonExitingRuntime() };
      const signIn = (routeAgentId: string) =>
        stageProviderAuthCandidate(
          {
            ...context,
            routeAgentId,
            params: {
              ...shared,
              kind: "provider-auth",
              authChoice: id,
              isRemoteProviderAuth: true,
              prompter: createWizardPrompter({}),
            },
          },
          true,
        );
      await expect(signIn("helper")).resolves.toMatchObject({
        error: expect.stringContaining('{"agentId":"helper","modelRef":"guided-context/helper"}'),
      });
      await expect(signIn("ready")).resolves.toMatchObject({ modelRef: "guided-context/ready" });
      await expect(
        stageProviderAutoCandidate(
          {
            ...context,
            params: { ...shared, kind: `provider-auto:${id}`, modelRef: `${id}/helper` },
          },
          id,
        ),
      ).resolves.toEqual({ error: '{"agentId":"helper","modelRef":"guided-context/helper"}' });
    });
  });

  it.each([
    ["a cancel", () => new WizardCancelledError()],
    ["back navigation", () => new WizardNavigationError("back")],
  ])("lets a declined provider setup reach the wizard as %s", async (_case, declined) => {
    await withOpenClawTestState({ label: "setup-provider-declined" }, async (state) => {
      const id = "declined-setup";
      const pluginDir = state.path(id);
      const pluginPath = path.relative(state.stateDir, pluginDir);
      await state.writeJson(`${pluginPath}/package.json`, {
        name: `@example/${id}`,
        version: "1.0.0",
        type: "commonjs",
        openclaw: { extensions: ["./index.cjs"], setupEntry: "./index.cjs" },
      });
      await state.writeJson(`${pluginPath}/openclaw.plugin.json`, {
        id,
        providers: [id],
        configSchema: { type: "object", properties: {} },
        setup: { requiresRuntime: true, providers: [{ id }] },
        providerAuthChoices: [
          {
            provider: id,
            method: "local",
            choiceId: id,
            choiceLabel: "Declined setup",
            appGuidedDiscovery: true,
          },
        ],
      });
      await state.writeText(
        `${pluginPath}/index.cjs`,
        `module.exports = { id: ${JSON.stringify(id)}, register(api) {
          api.registerProvider({ id: ${JSON.stringify(id)}, label: "Declined setup", auth: [{
            id: "local", label: "Local", kind: "custom", wizard: { choiceId: ${JSON.stringify(id)} },
            async run(ctx) {
              await ctx.prompter.confirm({ message: "Install?" });
              return { profiles: [] };
            },
          }] });
        } };`,
      );
      const cfg: OpenClawConfig = {
        plugins: {
          allow: [id],
          load: { paths: [pluginDir] },
          entries: { [id]: { enabled: true } },
          slots: { memory: "none" },
        },
      };
      await state.writeConfig(cfg);
      const work = stageProviderAuthCandidate(
        {
          cfg,
          snapshot: await readConfigFileSnapshot(),
          routeAgentId: "main",
          workspace: state.workspaceDir,
          agentDir: state.agentDir(),
          effects: { credentialsSaved: false, configPersisted: false },
          beforePersistentEffect: async () => {},
          params: {
            kind: "provider-auth",
            authChoice: id,
            surface: "gateway",
            runtime: createNonExitingRuntime(),
            isRemoteProviderAuth: true,
            prompter: createWizardPrompter({
              confirm: async () => {
                throw declined();
              },
            }),
          },
        },
        true,
      );
      await expect(work).rejects.toBeInstanceOf(declined().constructor);
    });
  });

  it.each([
    { flow: "managed wizard", profileCase: "matching-last" },
    { flow: "managed wizard", profileCase: "missing-match" },
    { flow: "app-guided auth", profileCase: "empty" },
    { flow: "app-guided auth", profileCase: "missing-match" },
  ] as const)(
    "materializes $flow model normalization with $profileCase profiles before retiring the provider",
    async ({ flow, profileCase }) => {
      await withOpenClawTestState({ label: "setup-plan-lifetime" }, async (state) => {
        const id = flow === "managed wizard" ? "managed-plan" : "guided-plan";
        const pluginDir = state.path(id);
        const pluginPath = path.relative(state.stateDir, pluginDir);
        const observationEvent = `${id}-observation`;
        const rawModelRef = `${id}/preview`;
        const canonicalModelRef = `${id}/canonical`;
        const profile = (provider: string) => ({
          profileId: `${provider}:default`,
          credential: { type: "api_key", provider, key: `synthetic-${provider}-key` },
        });
        const profiles =
          profileCase === "empty"
            ? []
            : [profile("unrelated"), ...(profileCase === "matching-last" ? [profile(id)] : [])];
        const observations: Array<[string, unknown]> = [];
        const observe = (phase: string, value: unknown) => {
          observations.push([phase, value]);
        };
        await state.writeJson(`${pluginPath}/package.json`, {
          name: `@example/${id}`,
          version: "1.0.0",
          type: "commonjs",
          openclaw: { extensions: ["./index.cjs"], setupEntry: "./index.cjs" },
        });
        await state.writeJson(`${pluginPath}/openclaw.plugin.json`, {
          id,
          providers: [id],
          configSchema: { type: "object", properties: {} },
          setup: { requiresRuntime: true, providers: [{ id }] },
          providerAuthChoices: [
            {
              provider: id,
              method: "synthetic",
              choiceId: id,
              choiceLabel: "Synthetic setup",
              ...(flow === "app-guided auth" ? { appGuidedAuth: "oauth" } : {}),
            },
          ],
        });
        await state.writeText(
          `${pluginPath}/index.cjs`,
          `
          const observationEvent = ${JSON.stringify(observationEvent)};
          module.exports = { id: ${JSON.stringify(id)}, register(api) {
            api.lifecycle.onDispose(() => process.emit(observationEvent, "dispose"));
            api.registerProvider({
              id: ${JSON.stringify(id)}, label: "Synthetic setup",
              normalizeModelId({ modelId }) {
                process.emit(observationEvent, "normalize", {
                  modelId,
                  aborted: api.lifecycle.signal.aborted,
                });
                return modelId === "preview" ? "canonical" : modelId;
              },
              auth: [{
                id: "synthetic", label: "Synthetic", kind: "oauth",
                wizard: { choiceId: ${JSON.stringify(id)} },
                async run(ctx) {
                  await ctx.prompter.note("auth entered", "Synthetic setup");
                  const result = {
                    profiles: ${JSON.stringify(profiles)}, defaultModel: ${JSON.stringify(rawModelRef)},
                    configPatch: { agents: { defaults: { models: {
                      [${JSON.stringify(rawModelRef)}]: { alias: "Starter" },
                    } } } },
                  };
                  process.emit(observationEvent, "auth-result", result.defaultModel);
                  return result;
                },
              }],
            });
          } };
          `,
        );
        const cfg: OpenClawConfig = {
          agents: { defaults: { model: { primary: "existing/model" } } },
          plugins: {
            allow: [id],
            load: { paths: [pluginDir] },
            entries: { [id]: { enabled: true } },
            slots: { memory: "none" },
          },
        };
        const originalConfig = structuredClone(cfg);
        await state.writeConfig(cfg);
        const snapshot = await readConfigFileSnapshot();
        const started = createDeferredCore();
        const release = createDeferredCore();
        let entered = false;
        process.on(observationEvent, observe);
        const work = stageProviderAuthCandidate(
          {
            cfg,
            snapshot,
            routeAgentId: "main",
            workspace: state.workspaceDir,
            agentDir: state.agentDir(),
            effects: { credentialsSaved: false, configPersisted: false },
            beforePersistentEffect: async () => {},
            params: {
              kind: "provider-auth",
              authChoice: id,
              surface: "gateway",
              runtime: createNonExitingRuntime(),
              isRemoteProviderAuth: true,
              prompter: createWizardPrompter({
                note: async (message) => {
                  if (message === "auth entered") {
                    entered = true;
                    started.resolve();
                    await release.promise;
                  }
                },
                confirm: async () => true,
                select: async (params) => {
                  const selected =
                    params.options.find((option) => option.value === true) ?? params.options[0];
                  if (!selected) {
                    throw new Error("Synthetic setup prompt had no choices");
                  }
                  return selected.value;
                },
              }),
            },
          },
          true,
        );
        try {
          await Promise.race([started.promise, work]);
          expect(entered).toBe(true);
          await withPluginLifecycleLease({ env: state.env, waitMs: 0 }, async (lease) =>
            lease.assertOwned(),
          );
          release.resolve();
          const plan = await work;
          expect(cfg).toEqual(originalConfig);
          const saved = loadAuthProfileStoreWithoutExternalProfiles(state.agentDir()).profiles;
          if (profileCase === "missing-match") {
            expect(plan).toEqual({ error: expect.stringContaining("did not return credentials") });
            expect(saved).toEqual({});
            expect(observations[0]).toEqual(["auth-result", rawModelRef]);
            expect(observations.at(-1)).toEqual(["dispose", undefined]);
            return;
          }
          expect(observations).toEqual([
            ["auth-result", rawModelRef],
            ["normalize", { modelId: "preview", aborted: false }],
            ["dispose", undefined],
          ]);
          if ("error" in plan) {
            throw new Error(plan.error);
          }
          expect(plan.modelRef).toBe(canonicalModelRef);
          expect(plan.config.agents?.defaults?.model).toMatchObject({ primary: "existing/model" });
          expect(plan.config.agents?.defaults?.models?.[canonicalModelRef]).toMatchObject({
            alias: "Starter",
          });
          if (profileCase === "matching-last") {
            expect(plan.authProfileId).toBeDefined();
            expect(Object.keys(saved)).toEqual([plan.authProfileId]);
            expect(saved[plan.authProfileId!]).toMatchObject(
              expectDefined(profiles[1]?.credential, "Expected the selected fixture credential"),
            );
          } else {
            expect(plan.authProfileId).toBeUndefined();
            expect(saved).toEqual({});
          }
        } finally {
          release.resolve();
          try {
            await work;
          } finally {
            process.off(observationEvent, observe);
          }
        }
      });
    },
  );
});

it("activates and restores setup credentials off-thread while preserving later neighboring writes", async () => {
  await withOpenClawTestState({ label: "setup-auth-publication" }, async (state) => {
    const profileId = "fixture:setup";
    const source: AuthProfileCredential = {
      type: "api_key",
      provider: "fixture",
      keyRef: { source: "env", provider: "default", id: "FIXTURE_KEY" },
    };
    const credential = {
      ...source,
      setup: { replacement: true, modelRef: "fixture/model", configJson: "{}" },
    };
    await state.writeAuthProfiles({ version: 1, profiles: { [profileId]: credential } });
    const agentDir = resolvePersistedAuthProfileOwnerAgentDir({
      agentDir: state.agentDir(),
      profileId,
    });
    await loadAuthProfileStoreWithoutExternalProfilesAsync(state.agentDir());
    const observation = observeHostDataSql();
    let receipt: SetupCredentialActivationReceipt;
    try {
      receipt = expectDefined(
        await activateSavedSetupCredential({ agentDir: state.agentDir(), profileId, credential }),
        "Expected activation receipt",
      );
      expect(
        observation.queries.filter((sql) => /\bauth_profile_(?:store|state)\b/iu.test(sql)),
      ).toEqual([]);
    } finally {
      observation.restore();
    }
    const persisted = captureAuthProfileStorePersistenceSnapshot(agentDir).credentialsRaw;
    expect(persisted).not.toHaveProperty(["profiles", profileId, "setup"]);
    expect(persisted).not.toHaveProperty(["profiles", profileId, "key"]);
    const revision = getRuntimeAuthProfileStoreCredentialsRevision();
    setRuntimeAuthProfileStoreSnapshot(
      { version: 1, profiles: { [profileId]: { ...source, key: "materialized-fixture-key" } } },
      state.agentDir(),
    );
    expect(getRuntimeAuthProfileStoreCredentialsRevision()).toBeGreaterThan(revision);
    expect(captureAuthProfileStorePersistenceSnapshot(agentDir).credentialsRaw).toEqual(persisted);
    expect(() => receipt.assertCurrent()).not.toThrow();
    await updateAuthProfileStoreWithLock({
      agentDir,
      saveOptions: { filterExternalAuthProfiles: false, syncExternalCli: false },
      updater(store) {
        store.profiles.neighbor = { type: "api_key", provider: "neighbor", key: "fixture-next" };
        store.usageStats = { neighbor: { lastUsed: 42 } };
        return true;
      },
    });
    await receipt.rollback();
    const restored = await loadAuthProfileStoreWithoutExternalProfilesAsync(state.agentDir());
    expect(restored.profiles[profileId]).toMatchObject(credential);
    expect(restored.profiles.neighbor).toEqual({
      type: "api_key",
      provider: "neighbor",
      key: "fixture-next",
    });
    expect(restored.usageStats?.neighbor?.lastUsed).toBe(42);
  });
});

function museScenario(version = "1.3", selectModel?: boolean, outcome = "success") {
  return {
    selectedModel: `meta/muse-spark-${version}`,
    modelName: `Muse Spark ${version}`,
    selectModel,
    outcome,
  };
}

it.each([
  museScenario(),
  museScenario("1.2"),
  museScenario("1.3", false),
  ...["cancel", "authority", "verification"].map((outcome) =>
    museScenario("1.3", undefined, outcome),
  ),
])(
  "sets up the Muse route for main (model: $selectedModel, selectModel: $selectModel, $outcome)",
  async ({ selectedModel, modelName, selectModel, outcome }) => {
    const setup = await fixture({ codex: true, primaryModel: modelRef });
    const starter = "meta/muse-spark-1.3";
    const original = { alias: "Existing Meta API model", agentRuntime: { id: "openclaw" } };
    const config = structuredClone(setup.config);
    const { agents, plugins, models } = config;
    assert(agents?.defaults?.models && plugins?.entries && models?.providers?.openai);
    agents.ownership = "explicit";
    agents.defaults.models[starter] = original;
    agents.entries = {
      main: { model: { primary: modelRef, fallbacks: ["stable/agent-fallback"] } },
      other: {},
    };
    plugins.entries.meta = { enabled: true };
    models.providers.openai.apiKey = "synthetic-working-primary-key";
    models.providers.meta = {
      baseUrl: "https://api.meta.ai/v1",
      models: [],
      apiKey: "synthetic-existing-meta-api-key",
    };
    const previousAgentModel = JSON.stringify(config.agents?.entries?.main?.model);
    const previousDefaultModel = JSON.stringify(config.agents?.defaults?.model);
    await fs.writeFile(setup.configPath, `${JSON.stringify(config, null, 2)}\n`);
    const phases: string[] = [];
    const verifySetup = vi.fn(async () => {
      phases.push("verify");
    });
    const choice = setupMuseProvider(setup, starter, {
      verifySetup,
      executionEnvironment: "host-only",
    });
    const record: PluginInstallRecord = {
      source: "npm",
      spec: "@openclaw/muse",
      installPath: path.join(path.dirname(setup.configPath), "extensions/muse"),
    };
    installRuntime.mockImplementation(async ({ cfg, beforePersistentEffect }) => {
      await beforePersistentEffect?.();
      phases.push("install");
      return {
        installed: true,
        status: "installed",
        pluginId: "muse",
        cfg: {
          ...cfg,
          plugins: {
            ...cfg.plugins,
            entries: { ...cfg.plugins?.entries, muse: { enabled: true } },
            installs: { muse: record },
          },
        },
      };
    });
    let authorized = true;
    const activateCandidate = () =>
      setup.runWithMetadata(() =>
        activateSetupInference({
          kind: "provider-auth",
          authChoice: "muse-code",
          agentId: "main",
          modelRef: selectedModel,
          ...(selectModel === undefined ? {} : { selectModel }),
          nativeSessionCatalogsEnabled: false,
          surface: "gateway",
          runtime: createNonExitingRuntime(),
          prompter: setup.prompter,
          onActivationStarted: () => phases.push("activate"),
          assertCurrent: () => {
            if (!authorized) {
              throw new Error("setup authority revoked");
            }
          },
        }),
      );
    if (outcome !== "success") {
      if (outcome === "cancel") {
        vi.mocked(setup.prompter.select).mockRejectedValueOnce(new WizardCancelledError());
        await expect(activateCandidate()).rejects.toThrow(WizardCancelledError);
      } else if (outcome === "authority") {
        vi.mocked(setup.prompter.select).mockImplementationOnce(async () => {
          authorized = false;
          return "continue";
        });
        await expect(activateCandidate()).rejects.toThrow("setup authority revoked");
      } else {
        verifySetup.mockRejectedValueOnce(new Error("native verification refused"));
        expect(await activateCandidate()).toMatchObject({ ok: false });
      }
      const unchanged = (await readConfigFileSnapshot()).sourceConfig;
      expect(unchanged.agents).toEqual(config.agents);
      expect(unchanged.plugins).toEqual(config.plugins);
      if (outcome !== "verification") {
        expect(verifySetup).not.toHaveBeenCalled();
      }
      return;
    }
    if (selectModel === false) {
      vi.spyOn(providerChoices, "resolveManifestDeclaredProviderAuthChoices").mockReturnValue([
        choice,
      ]);
      const activate = setupExecution.activateGatewaySetupInference;
      vi.spyOn(setupExecution, "activateGatewaySetupInference").mockImplementation((params) =>
        setup.runWithMetadata(() =>
          activate({
            ...params,
            nativeSessionCatalogsEnabled: false,
          }),
        ),
      );
      const login = setupLoginSession(() => config, {
        sessionId: "muse-access",
        authChoice: "meta/muse-code",
        agentId: "main",
      });
      const unsubscribe = registerConfigWriteListener(
        (event) => {
          const claim = expectDefined(
            getRuntimeConfigWriteApplication(event)?.claim(),
            "runtime activation receipt",
          );
          void expectDefined(
            claim.prepare,
            "runtime activation preparation",
          )(() => {}).then(() => claim.settle("applied-restart-required"));
        },
        {
          ownsRuntimeActivationFor: setup.configPath,
          preCommitRuntimePreflight: async (sourceConfig, runtimeRefresh) => {
            expect(runtimeRefresh?.requireImmediateApplication).not.toBe(true);
            return { runtimeConfig: sourceConfig, compareConfig: sourceConfig };
          },
        },
      );
      try {
        setRuntimeConfigSnapshot(config, config);
        const session = await login.start();
        let consent = await session.next();
        while (consent.step?.type === "progress") {
          consent = await session.next();
        }
        expect(consent.step).toMatchObject({
          type: "select",
          message: expect.stringContaining("Use Muse Code’s native permissions?"),
        });
        expect(verifySetup).not.toHaveBeenCalled();
        await session.answer(expectDefined(consent.step, "consent step").id, "continue");
        await whenAdmittedWizardSessionSettled(session);
        expect(session.getStatus(), session.getError()).toBe("done");
        await expect(session.next()).resolves.toMatchObject({
          done: true,
          status: "done",
          modelActivation: { modelRef: selectedModel, modelName },
        });
      } finally {
        unsubscribe();
        resetConfigRuntimeState();
      }
    } else {
      const result = await activateCandidate();
      expect(result).toMatchObject({ ok: true, modelRef: selectedModel, modelName });
    }
    if (selectModel !== false) {
      expect(phases.indexOf("activate")).toBeLessThan(phases.indexOf("install"));
      const verification = phases.indexOf("verify");
      expect(verification).toBeGreaterThan(phases.indexOf("install"));
      expect(phases.indexOf("activate", verification + 1)).toBeGreaterThan(verification);
    }
    const selected = (await readConfigFileSnapshot()).sourceConfig;
    const main = selected.agents?.entries?.main;
    expect(main?.nativeRuntimeConsent).toEqual(["muse"]);
    expect(selected.agents?.entries?.other?.nativeRuntimeConsent).toBeUndefined();
    if (selectModel === false) {
      expect(JSON.stringify(main?.model)).toBe(previousAgentModel);
    } else {
      expect(resolveAgentModelPrimaryValue(main?.model)).toBe(selectedModel);
    }
    expect(JSON.stringify(selected.agents?.defaults?.model)).toBe(previousDefaultModel);
    expect(
      resolveModelRuntimePolicy({ config: selected, modelId: selectedModel, agentId: "main" })
        .policy?.id,
    ).toBe("muse");
    expect(main?.models?.[selectedModel]?.agentRuntime?.id).toBe("muse");
    expect(
      resolveModelRuntimePolicy({ config: selected, modelId: starter, agentId: "other" }).policy
        ?.id,
    ).toBe("openclaw");
    expect(selected.plugins?.entries?.muse?.enabled).toBe(true);
    expect(selected.agents?.defaults?.models?.[starter]).toEqual(original);
    expect(selected.models?.providers?.meta?.apiKey).toBe("synthetic-existing-meta-api-key");
    expect(setup.run).not.toHaveBeenCalled();
  },
);
