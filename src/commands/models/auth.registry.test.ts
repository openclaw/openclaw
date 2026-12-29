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
import { withMockedPlatform } from "../../test-utils/vitest-spies.js";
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

it("names the plugins that plugins.allow blocks instead of a missing provider", async () => {
  const root = fs.realpathSync(tempDirs.makeTempDir());
  const writePlugin = (
    dir: string,
    id: string,
    provider: string,
    method: string,
    manifest: Record<string, unknown> = {
      providerAuthChoices: [{ provider, method, choiceId: `${id}-${method}` }],
    },
  ) => {
    fs.mkdirSync(dir, { recursive: true });
    writeFixtureJsonSync(path.join(dir, "openclaw.plugin.json"), {
      id,
      providers: [provider],
      configSchema: { type: "object" },
      ...manifest,
    });
    fs.writeFileSync(
      path.join(dir, "index.cjs"),
      `module.exports = { id: "${id}", register(api) {
        api.registerProvider({ id: "${provider}", label: "Fixture", auth: [{
          id: "${method}", label: "Fixture", kind: "custom",
          async run() { throw new Error("started ${id} ${method}"); }
        }] });
      } };`,
    );
    return dir;
  };
  const paths = [
    writePlugin(path.join(root, "main"), "fixture-main", "main-provider", "device", {
      providers: ["main-provider", "credential-only"],
      providerAuthAliases: { "auth-alias": "main-provider" },
      setup: {
        providers: [{ id: "setup-only" }, { id: "credential-only", authMethods: ["api-key"] }],
      },
      providerAuthChoices: [{ provider: "main-provider", method: "device", choiceId: "main" }],
    }),
    writePlugin(path.join(root, "key"), "fixture-key", "shared-provider", "api-key"),
    writePlugin(path.join(root, "oauth"), "fixture-oauth", "shared-provider", "oauth"),
    writePlugin(path.join(root, "mac"), "fixture-mac", "mac-provider", "local", {
      providers: ["mac-provider", "mixed-provider"],
      providerAuthChoices: [
        { provider: "mac-provider", method: "local", choiceId: "mac", platforms: ["darwin"] },
        { provider: "mixed-provider", method: "local", choiceId: "mixed", platforms: ["darwin"] },
        { provider: "mixed-provider", method: "api-key", choiceId: "mixed-key" },
      ],
    }),
  ];
  const workspacePlugins = path.join(root, ".openclaw", "extensions");
  writePlugin(path.join(workspacePlugins, "ws"), "fixture-ws", "ws-provider", "api-key", {});
  writePlugin(path.join(workspacePlugins, "claim"), "fixture-claim", "shared-provider", "api-key");
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
  setActivePluginRegistry(createEmptyPluginRegistry());
  const login = (provider: string, method?: string, plugins = {}) =>
    runModelsAuthLoginFlowCore({
      provider,
      method,
      agent: "main",
      config: {
        agents: { defaults: { workspace: root } },
        plugins: { allow: ["some-other-plugin"], load: { paths }, ...plugins },
      },
      runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
      prompter: createWizardPrompter({}),
    });

  for (const [provider, method, id, advice, retry] of [
    ["main-provider", "device", "fixture-main", 'Add "fixture-main" to', "started fixture-main"],
    ["setup-only", undefined, "fixture-main", 'Add "fixture-main" to', "main-provider"],
    ["auth-alias", undefined, "fixture-main", 'Add "fixture-main" to', "main-provider"],
    ["ws-provider", "api-key", "fixture-ws", '"fixture-ws" (workspace plugin)', "started"],
    ["shared-provider", "oauth", "fixture-oauth", "Add the one you want", "started fixture-oauth"],
    [
      "shared-provider",
      "oauth",
      "fixture-key",
      'it: "fixture-key", "fixture-oauth". Add the one',
      "without --method",
    ],
  ] as const) {
    await expect(login(provider, method)).rejects.toThrow(advice);
    await expect(login(provider, method, { allow: [id] })).rejects.toThrow(retry);
  }
  for (const plugins of [{ deny: ["fixture-main"] }, { enabled: false }]) {
    await expect(login("main-provider", "device", plugins)).rejects.toThrow("No provider plugins");
  }
  await expect(login("credential-only")).rejects.toThrow("No provider plugins found");
  for (const [platform, provider, message] of [
    ["linux", "mac-provider", "No provider plugins found"],
    ["darwin", "mac-provider", 'Add "fixture-mac" to'],
    ["linux", "mixed-provider", 'Add "fixture-mac" to'],
  ] as const) {
    await withMockedPlatform(platform, () => expect(login(provider)).rejects.toThrow(message));
  }
});
