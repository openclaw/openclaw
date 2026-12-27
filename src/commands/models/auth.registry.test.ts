import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../../test/helpers/wizard-prompter.js";
import { writeFixtureJsonSync } from "../../cli/cli-fixtures.test-support.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import {
  isPluginRegistryRetired,
  getPluginLoaderCacheState,
} from "../../plugins/registry-lifecycle.js";
import {
  clearActivePluginRegistry,
  getActivePluginRegistry,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { createSyncSuiteTempRootTracker } from "../../plugins/test-helpers/fs-fixtures.js";
import { resolveAllowlistBlockedProviderHint } from "./auth-context.js";
import { runModelsAuthLoginFlowCore } from "./auth.js";

const tempDirs = createSyncSuiteTempRootTracker("models-auth-registry");

afterEach(async () => {
  await clearActivePluginRegistry();
  getPluginLoaderCacheState().clear();
  clearPluginMetadataLifecycleCaches();
  vi.unstubAllEnvs();
  tempDirs.cleanup();
});

it("keeps the active plugin registry when provider sign-in is declined", async () => {
  const root = fs.realpathSync(tempDirs.makeTempDir());
  const pluginDir = path.join(root, "provider");
  fs.mkdirSync(pluginDir);
  writeFixtureJsonSync(path.join(pluginDir, "openclaw.plugin.json"), {
    id: "auth-registry-fixture",
    providers: ["fixture-provider"],
    configSchema: { type: "object" },
  });
  fs.writeFileSync(
    path.join(pluginDir, "index.cjs"),
    `module.exports = {
      id: "auth-registry-fixture",
      register(api) {
        api.registerProvider({
          id: "fixture-provider",
          label: "Fixture provider",
          auth: [{
            id: "synthetic", label: "Synthetic", kind: "custom",
            async run() { throw new Error("Auth must not start after sign-in is declined"); }
          }]
        });
      }
    };`,
  );
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  const registry = createEmptyPluginRegistry();
  setActivePluginRegistry(registry);
  const declined = new Error("Sign-in declined");
  const prompter = createWizardPrompter({
    note: vi.fn(async () => {
      throw declined;
    }),
  });

  await expect(
    runModelsAuthLoginFlowCore({
      provider: "fixture-provider",
      method: "synthetic",
      agent: "main",
      config: {
        agents: { entries: { main: { workspace: root } } },
        plugins: {
          allow: ["auth-registry-fixture"],
          load: { paths: [pluginDir] },
        },
      },
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      prompter,
    }),
  ).rejects.toBe(declined);
  expect(prompter.note).toHaveBeenCalledOnce();
  expect(getActivePluginRegistry() === registry).toBe(true);
  expect(isPluginRegistryRetired(registry)).toBe(false);
});

it("names the allowlist blocker instead of saying no provider plugins are installed", async () => {
  const root = fs.realpathSync(tempDirs.makeTempDir());
  const pluginDir = path.join(root, "provider");
  fs.mkdirSync(pluginDir);
  writeFixtureJsonSync(path.join(pluginDir, "openclaw.plugin.json"), {
    id: "allowlist-fixture",
    providers: ["fixture-provider", "credential-only-provider"],
    providerAuthChoices: [
      {
        provider: "fixture-provider",
        method: "synthetic",
        choiceId: "fixture-provider-synthetic",
        appGuidedAuth: "oauth",
      },
    ],
    configSchema: { type: "object" },
  });
  fs.writeFileSync(
    path.join(pluginDir, "index.cjs"),
    `module.exports = {
      id: "allowlist-fixture",
      register(api) {
        api.registerProvider({
          id: "fixture-provider",
          label: "Fixture provider",
          auth: [{
            id: "synthetic", label: "Synthetic", kind: "custom",
            async run() { throw new Error("Auth must not start"); }
          }]
        });
      }
    };`,
  );
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  const registry = createEmptyPluginRegistry();
  setActivePluginRegistry(registry);

  await expect(
    runModelsAuthLoginFlowCore({
      provider: "fixture-provider",
      method: "synthetic",
      agent: "main",
      config: {
        agents: { entries: { main: { workspace: root } } },
        plugins: {
          allow: ["some-other-plugin"],
          load: { paths: [pluginDir] },
        },
      },
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      prompter: createWizardPrompter({}),
    }),
  ).rejects.toThrow(/installed but blocked by `plugins\.allow`.*"allowlist-fixture"/);

  await expect(
    runModelsAuthLoginFlowCore({
      provider: "credential-only-provider",
      agent: "main",
      config: {
        agents: { entries: { main: { workspace: root } } },
        plugins: {
          allow: ["some-other-plugin"],
          load: { paths: [pluginDir] },
        },
      },
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      prompter: createWizardPrompter({}),
    }),
  ).rejects.not.toThrow(/installed but blocked by `plugins\.allow`/);
});

it("offline ambiguous device-code alias names the exact methods to select", async () => {
  const root = fs.realpathSync(tempDirs.makeTempDir());
  const pluginDir = path.join(root, "provider");
  fs.mkdirSync(pluginDir);
  writeFixtureJsonSync(path.join(pluginDir, "openclaw.plugin.json"), {
    id: "allowlist-device-fixture",
    providers: ["fixture-copilot"],
    providerAuthChoices: [
      {
        provider: "fixture-copilot",
        method: "device",
        choiceId: "fixture-copilot-device",
        appGuidedAuth: "device-code",
      },
      {
        provider: "fixture-copilot",
        method: "device-enterprise",
        choiceId: "fixture-copilot-enterprise",
        appGuidedAuth: "device-code",
      },
    ],
    configSchema: { type: "object" },
  });
  fs.writeFileSync(
    path.join(pluginDir, "index.cjs"),
    `module.exports = {
      id: "allowlist-device-fixture",
      register(api) {
        api.registerProvider({
          id: "fixture-copilot",
          label: "Fixture Copilot",
          auth: [
            { id: "device", label: "Fixture device login", kind: "device_code",
              async run() { throw new Error("Auth must not start"); } },
            { id: "device-enterprise", label: "Fixture enterprise login", kind: "device_code",
              async run() { throw new Error("Auth must not start"); } },
          ]
        });
      }
    };`,
  );
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  setActivePluginRegistry(createEmptyPluginRegistry());
  const config = {
    agents: { entries: { main: { workspace: root } } },
    plugins: {
      allow: ["some-other-plugin"],
      load: { paths: [pluginDir] },
    },
  };

  await expect(
    runModelsAuthLoginFlowCore({
      provider: "fixture-copilot",
      method: "device-code",
      agent: "main",
      config,
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      prompter: createWizardPrompter({}),
    }),
  ).rejects.toThrow(
    /blocked by `plugins\.allow`.*"allowlist-device-fixture".*sign in with `--provider fixture-copilot --method device` or `--provider fixture-copilot --method device-enterprise`/,
  );
});

it("offline allowlist hint covers declared choices that Gateway preflight cannot start", async () => {
  const root = fs.realpathSync(tempDirs.makeTempDir());
  const pluginDir = path.join(root, "provider");
  fs.mkdirSync(pluginDir);
  writeFixtureJsonSync(path.join(pluginDir, "openclaw.plugin.json"), {
    id: "allowlist-offline-fixture",
    providers: ["fixture-offline"],
    providerAuthChoices: [
      {
        provider: "fixture-offline",
        method: "local",
        choiceId: "fixture-offline-local",
      },
    ],
    configSchema: { type: "object" },
  });
  fs.writeFileSync(
    path.join(pluginDir, "index.cjs"),
    `module.exports = {
      id: "allowlist-offline-fixture",
      register(api) {
        api.registerProvider({
          id: "fixture-offline",
          label: "Fixture Offline",
          auth: [{
            id: "local", label: "Local", kind: "custom",
            async run() { throw new Error("Auth must not start"); }
          }]
        });
      }
    };`,
  );
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  setActivePluginRegistry(createEmptyPluginRegistry());
  const config = {
    agents: { entries: { main: { workspace: root } } },
    plugins: {
      allow: ["some-other-plugin"],
      load: { paths: [pluginDir] },
    },
  };

  await expect(
    runModelsAuthLoginFlowCore({
      provider: "fixture-offline",
      agent: "main",
      config,
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      prompter: createWizardPrompter({}),
    }),
  ).rejects.toThrow(/installed but blocked by `plugins\.allow`.*"allowlist-offline-fixture"/);
  expect(
    resolveAllowlistBlockedProviderHint({
      provider: "fixture-offline",
      config,
      workspaceDir: root,
      mode: "gateway",
    }),
  ).toBeUndefined();
});

it("offline allowlist hint covers aliases and method labels", async () => {
  const root = fs.realpathSync(tempDirs.makeTempDir());
  const pluginDir = path.join(root, "provider");
  fs.mkdirSync(pluginDir);
  writeFixtureJsonSync(path.join(pluginDir, "openclaw.plugin.json"), {
    id: "allowlist-alias-fixture",
    providers: ["fixture-canonical", "fixture-alias"],
    setup: { providers: [{ id: "fixture-canonical" }] },
    providerAuthChoices: [
      {
        provider: "fixture-canonical",
        method: "device",
        choiceId: "fixture-canonical-device",
        choiceLabel: "Fixture menu label",
        appGuidedAuth: "device-code",
      },
    ],
    configSchema: { type: "object" },
  });
  fs.writeFileSync(
    path.join(pluginDir, "index.cjs"),
    `module.exports = { id: "allowlist-alias-fixture", register() {} };`,
  );
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  setActivePluginRegistry(createEmptyPluginRegistry());
  const config = {
    agents: { entries: { main: { workspace: root } } },
    plugins: {
      allow: ["some-other-plugin"],
      load: { paths: [pluginDir] },
    },
  };
  const hint = /installed but blocked by `plugins\.allow`.*"allowlist-alias-fixture"/;
  expect(
    resolveAllowlistBlockedProviderHint({
      provider: "fixture-alias",
      config,
      workspaceDir: root,
      mode: "offline",
    }),
  ).toMatch(hint);
  expect(
    resolveAllowlistBlockedProviderHint({
      provider: "fixture-canonical",
      method: "Fixture device login",
      config,
      workspaceDir: root,
      mode: "offline",
    }),
  ).toMatch(hint);
  expect(
    resolveAllowlistBlockedProviderHint({
      provider: "fixture-canonical",
      method: "no-such-method",
      config,
      workspaceDir: root,
      mode: "offline",
    }),
  ).toMatch(hint);
  expect(
    resolveAllowlistBlockedProviderHint({
      provider: "fixture-canonical",
      method: "Fixture menu label",
      config,
      workspaceDir: root,
      mode: "offline",
    }),
  ).toMatch(/and the same method\. If that method is not accepted, use `--method device`\.$/);
});

it("offline allowlist diagnostic names an alias with an explicit method", async () => {
  const root = fs.realpathSync(tempDirs.makeTempDir());
  const pluginDir = path.join(root, "provider");
  fs.mkdirSync(pluginDir);
  writeFixtureJsonSync(path.join(pluginDir, "openclaw.plugin.json"), {
    id: "allowlist-alias-method-fixture",
    providers: ["fixture-qwen", "fixture-qwencloud"],
    setup: { providers: [{ id: "fixture-qwen", envVars: ["FIXTURE_QWEN_API_KEY"] }] },
    providerAuthChoices: [
      {
        provider: "fixture-qwen",
        method: "standard-api-key",
        choiceId: "fixture-qwen-standard",
        appGuidedSecret: true,
      },
      {
        provider: "fixture-qwen",
        method: "api-key",
        choiceId: "fixture-qwen-key",
        appGuidedSecret: true,
      },
    ],
    configSchema: { type: "object" },
  });
  fs.writeFileSync(
    path.join(pluginDir, "index.cjs"),
    `module.exports = {
      id: "allowlist-alias-method-fixture",
      register(api) {
        api.registerProvider({
          id: "fixture-qwen",
          label: "Fixture Qwen",
          aliases: ["fixture-qwencloud"],
          auth: [{
            id: "standard-api-key", label: "Standard API Key", kind: "custom",
            async run() { throw new Error("Auth must not start"); }
          }]
        });
      }
    };`,
  );
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  setActivePluginRegistry(createEmptyPluginRegistry());
  const config = {
    agents: { entries: { main: { workspace: root } } },
    plugins: {
      allow: ["some-other-plugin"],
      load: { paths: [pluginDir] },
    },
  };
  const hint = resolveAllowlistBlockedProviderHint({
    provider: "fixture-qwencloud",
    method: "standard-api-key",
    config,
    workspaceDir: root,
    mode: "offline",
  });
  expect(hint).toMatch(
    /installed but blocked by `plugins\.allow`.*"allowlist-alias-method-fixture"/,
  );
  expect(hint).not.toMatch(/to enable sign-in/);
  expect(
    resolveAllowlistBlockedProviderHint({
      provider: "fixture-qwencloud",
      method: "no-such-method",
      config,
      workspaceDir: root,
      mode: "offline",
    }),
  ).toMatch(
    /rerun without `--provider` to choose a sign-in\. If that method is not accepted, leave it out too\.$/,
  );
  expect(
    resolveAllowlistBlockedProviderHint({
      provider: "fixture-qwencloud",
      method: " api-key ",
      config,
      workspaceDir: root,
      mode: "offline",
    }),
  ).toMatch(
    /rerun without `--provider` to choose a sign-in\. If that method is not accepted, leave it out too\.$/,
  );
});

it("offline allowlist diagnostic names a catalog-only provider", async () => {
  const root = fs.realpathSync(tempDirs.makeTempDir());
  const pluginDir = path.join(root, "provider");
  fs.mkdirSync(pluginDir);
  writeFixtureJsonSync(path.join(pluginDir, "openclaw.plugin.json"), {
    id: "allowlist-catalog-fixture",
    providers: ["fixture-byteplus", "fixture-byteplus-plan"],
    providerAuthAliases: {
      "fixture-byteplus-plan": "fixture-byteplus",
      "fixture-auth-alias": "fixture-byteplus",
    },
    setup: { providers: [{ id: "fixture-byteplus", envVars: ["FIXTURE_BYTEPLUS_API_KEY"] }] },
    providerAuthChoices: [
      {
        provider: "fixture-byteplus",
        method: "api-key",
        choiceId: "fixture-byteplus-api-key",
        appGuidedSecret: true,
      },
    ],
    configSchema: { type: "object" },
  });
  fs.writeFileSync(
    path.join(pluginDir, "index.cjs"),
    `module.exports = {
      id: "allowlist-catalog-fixture",
      register(api) {
        api.registerProvider({
          id: "fixture-byteplus",
          label: "Fixture BytePlus",
          auth: [{
            id: "api-key", label: "API Key", kind: "custom",
            async run() { throw new Error("Auth must not start"); }
          }]
        });
      }
    };`,
  );
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  setActivePluginRegistry(createEmptyPluginRegistry());
  const config = {
    agents: { entries: { main: { workspace: root } } },
    plugins: {
      allow: ["some-other-plugin"],
      load: { paths: [pluginDir] },
    },
  };
  await expect(
    runModelsAuthLoginFlowCore({
      provider: "fixture-byteplus-plan",
      agent: "main",
      config,
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      prompter: createWizardPrompter({}),
    }),
  ).rejects.toThrow(/installed but blocked by `plugins\.allow`.*"allowlist-catalog-fixture"/);
  for (const provider of ["fixture-byteplus-plan", "fixture-auth-alias"]) {
    expect(
      resolveAllowlistBlockedProviderHint({
        provider,
        config,
        workspaceDir: root,
        mode: "offline",
      }),
    ).toMatch(
      /Add "allowlist-catalog-fixture" to `plugins\.allow`, then sign in with `--provider fixture-byteplus`\.$/,
    );
  }
});

it("allowlist diagnostic keeps an alias's method and matches Gateway preflight", async () => {
  const root = fs.realpathSync(tempDirs.makeTempDir());
  const pluginDir = path.join(root, "provider");
  fs.mkdirSync(pluginDir);
  const choice = (provider: string, method: string, appGuidedAuth?: string) => ({
    provider,
    method,
    choiceId: `${provider}-${method}`,
    ...(appGuidedAuth ? { appGuidedAuth, credentialOnly: true } : { appGuidedSecret: true }),
  });
  writeFixtureJsonSync(path.join(pluginDir, "openclaw.plugin.json"), {
    id: "allowlist-method-fixture",
    providers: [
      "fixture-target",
      "fixture-search",
      "fixture-scoped",
      "Fixture-Mixed",
      "fixture-lower",
    ],
    setup: { providers: [{ id: "fixture-search" }] },
    providerAuthAliases: {
      "fixture-alias": "fixture-target",
      "fixture-scoped": { provider: "fixture-target", baseUrls: ["https://scoped.example/v1"] },
    },
    providerAuthChoices: [
      choice("fixture-target", "api-key"),
      choice("fixture-target", "oauth", "device-code"),
      choice("Fixture-Mixed", "device", "device-code"),
      choice("fixture-lower", "device", "device-code"),
    ],
    configSchema: { type: "object" },
  });
  fs.writeFileSync(path.join(pluginDir, "index.cjs"), "module.exports = { register() {} };");
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  const config = { plugins: { allow: ["some-other-plugin"], load: { paths: [pluginDir] } } };
  const hint = (mode: "gateway" | "offline", provider: string, method?: string) =>
    resolveAllowlistBlockedProviderHint({ provider, method, config, workspaceDir: root, mode });

  const target = "then sign in with `--provider fixture-target";
  expect(hint("offline", "fixture-alias")).toContain(`${target}\`.`);
  expect(hint("offline", "fixture-alias", " API-Key ")).toContain(`${target} --method api-key\`.`);
  expect(hint("offline", "fixture-alias", "device-code")).toContain(`${target} --method oauth\`.`);
  expect(hint("offline", "fixture-alias", "Fixture API key")).toContain(
    "then retry with `--provider fixture-target` and the same method. If that method is not accepted, use `--method api-key` or `--method oauth`.",
  );
  for (const provider of ["fixture-search", "fixture-scoped"]) {
    expect(hint("offline", provider)).toContain(
      'Add "allowlist-method-fixture" to `plugins.allow`, then rerun without `--provider` to choose a sign-in.',
    );
  }
  expect(hint("offline", "Fixture-Mixed", "device")).toContain("to enable sign-in");
  expect(hint("gateway", "fixture-lower", "device")).toContain("to enable sign-in");
  expect(hint("gateway", "fixture-mixed", "device")).toBeUndefined();
});

it("offline allowlist diagnostic uses setup eligibility for workspace plugins", async () => {
  const root = fs.realpathSync(tempDirs.makeTempDir());
  const writePlugin = (dir: string, id: string, provider: string, declared: boolean) => {
    fs.mkdirSync(dir, { recursive: true });
    writeFixtureJsonSync(path.join(dir, "openclaw.plugin.json"), {
      id,
      providers: [provider],
      ...(declared
        ? {
            providerAuthChoices: [
              { provider, method: "api-key", choiceId: `${id}-key`, appGuidedSecret: true },
              {
                provider,
                method: "device",
                choiceId: `${id}-device`,
                appGuidedAuth: "device-code",
              },
            ],
          }
        : {}),
      configSchema: { type: "object" },
    });
    fs.writeFileSync(
      path.join(dir, "index.cjs"),
      `module.exports = {
        id: ${JSON.stringify(id)},
        register(api) {
          api.registerProvider({
            id: ${JSON.stringify(provider)},
            label: "Fixture",
            auth: [{
              id: "api-key", label: "API key", kind: "custom",
              async run() { throw new Error("started " + ${JSON.stringify(id)}); }
            }, {
              id: "device", label: "Device login", kind: "device_code",
              async run() { throw new Error("started device " + ${JSON.stringify(id)}); }
            }]
          });
        }
      };`,
    );
  };
  const workspacePlugin = (id: string) => path.join(root, ".openclaw", "extensions", id);
  const installedDir = path.join(root, "installed");
  writePlugin(workspacePlugin("fixture-ws"), "fixture-ws", "ws-provider", true);
  writePlugin(workspacePlugin("fixture-bare"), "fixture-bare", "bare-provider", false);
  writePlugin(workspacePlugin("fixture-claim"), "fixture-claim", "shared-provider", true);
  writePlugin(installedDir, "fixture-installed", "shared-provider", true);
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  setActivePluginRegistry(createEmptyPluginRegistry());
  const configWith = (plugins: { allow?: string[]; deny?: string[]; enabled?: boolean }) => ({
    agents: { defaults: { workspace: root } },
    plugins: { allow: ["some-other-plugin"], load: { paths: [installedDir] }, ...plugins },
  });
  const login = (provider: string, plugins = {}, method = "api-key") =>
    runModelsAuthLoginFlowCore({
      provider,
      method,
      agent: "main",
      config: configWith(plugins),
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      prompter: createWizardPrompter({}),
    });

  for (const [provider, id, advice] of [
    ["ws-provider", "fixture-ws", '"fixture-ws" (workspace plugin) to `plugins.allow` to enable'],
    ["bare-provider", "fixture-bare", '"fixture-bare" (workspace plugin) to `plugins.allow`, then'],
    [
      "shared-provider",
      "fixture-installed",
      'Add "fixture-installed" to `plugins.allow` to enable',
    ],
  ] as const) {
    await expect(login(provider)).rejects.toThrow(advice);
    await expect(login(provider, { allow: ["some-other-plugin", id] })).rejects.toThrow(
      `started ${id}`,
    );
  }
  await expect(login("ws-provider", {}, "device-code")).rejects.toThrow(
    "then sign in with `--provider ws-provider --method device`.",
  );
  await expect(login("ws-provider", { allow: ["fixture-ws"] }, "device")).rejects.toThrow(
    "started device fixture-ws",
  );
  for (const plugins of [{ deny: ["fixture-ws"] }, { enabled: false }]) {
    await expect(login("ws-provider", plugins)).rejects.toThrow("No provider plugins found");
  }
  const hint = (mode: "gateway" | "offline", workspaceDir: string) =>
    resolveAllowlistBlockedProviderHint({
      provider: "ws-provider",
      config: configWith({}),
      workspaceDir,
      mode,
    });
  expect(hint("gateway", root)).toBeUndefined();
  expect(hint("offline", path.join(root, "another-workspace"))).toBeUndefined();
});
