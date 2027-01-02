import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import { withPluginGenerationSourceCustody } from "./plugin-generation-source-lookup.js";
import { bindPluginInstanceModuleLoader } from "./plugin-instance-module-loader.js";
import { PluginInstance } from "./plugin-instance.js";
import { withPluginSourceCaptureDirectory } from "./plugin-package-metadata-capture.js";

const temp = useAutoCleanupTempDirTracker(afterEach);
const instances: PluginInstance[] = [];
afterEach(async () => {
  for (const instance of instances.splice(0).toReversed()) {
    await instance.dispose();
  }
});

type Entry = {
  url: string;
  readLate(): unknown;
  default: {
    register(api: unknown): void;
    loadChannelPlugin(): { id: string };
  };
};

function fixture() {
  const root = fs.realpathSync(temp.make("native-channel-companion-"));
  const captures = temp.make("native-channel-companion-captures-");
  const entry = path.join(root, "index.js");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
  fs.writeFileSync(
    entry,
    `import { defineBundledChannelEntry, loadBundledEntryExportSync } from 'openclaw/plugin-sdk/channel-entry-contract';
     export const url = import.meta.url;
     export const readLate = () => loadBundledEntryExportSync(import.meta.url, {
       specifier: './late.js', exportName: 'value',
     });
     export default defineBundledChannelEntry({
       id: 'fixture', name: 'Fixture', description: 'Native channel fixture',
       importMetaUrl: import.meta.url,
       plugin: { specifier: './channel-plugin-api.js', exportName: 'plugin' },
     });`,
  );
  fs.writeFileSync(
    path.join(root, "channel-plugin-api.js"),
    "export const plugin = { id: 'fixture' };",
  );
  const bind = () => {
    const instance = new PluginInstance("fixture");
    instances.push(instance);
    withPluginSourceCaptureDirectory(captures, () =>
      withPluginCache(createPluginCache(), () =>
        bindPluginInstanceModuleLoader({
          instance,
          origin: "config",
          source: entry,
          rootDir: root,
        }),
      ),
    );
    return instance;
  };
  return { root, entry, captures, bind };
}

function register(instance: PluginInstance, entry: string) {
  const module = instance.loadModule(entry) as Entry;
  const registerChannel = vi.fn();
  module.default.register({ registrationMode: "full", registerChannel, runtime: {} });
  expect(registerChannel).toHaveBeenCalledWith({
    plugin: expect.objectContaining({ id: "fixture" }),
  });
  expect(module.default.loadChannelPlugin().id).toBe("fixture");
  return module;
}

it("loads a native ESM channel companion through its captured import.meta.url", () => {
  const { entry, bind } = fixture();
  register(bind(), entry);
});

it("loads a native ESM channel companion after recovery and removal of its source", async () => {
  const { root, entry, captures, bind } = fixture();
  const first = bind();
  register(first, entry);
  const recovery = await withPluginSourceCaptureDirectory(captures, () =>
    first.captureModuleLoaderRecovery(),
  );
  await first.dispose();
  fs.rmSync(root, { recursive: true });
  const restored = new PluginInstance("fixture");
  instances.push(restored);
  try {
    withPluginSourceCaptureDirectory(captures, () =>
      withPluginCache(createPluginCache(), () => recovery.bind(restored)),
    );
    register(restored, entry);
    const again = await withPluginSourceCaptureDirectory(captures, () =>
      restored.captureModuleLoaderRecovery(),
    );
    await restored.dispose();
    const final = new PluginInstance("fixture");
    instances.push(final);
    try {
      withPluginSourceCaptureDirectory(captures, () =>
        withPluginCache(createPluginCache(), () => again.bind(final)),
      );
      const module = register(final, entry);
      const late = path.join(path.dirname(fileURLToPath(module.url)), "late.js");
      fs.writeFileSync(late, "export const value = 'uncaptured injected companion';");
      expect(() => module.readLate()).toThrow(/outside the plugin's captured module graph/);
    } finally {
      await again.dispose();
    }
  } finally {
    await recovery.dispose();
  }
});

it("loads native ESM companions in independent source-custody forks", async () => {
  const { entry, bind } = fixture();
  await withPluginGenerationSourceCustody(async () => {
    const first = bind();
    const firstModule = register(first, entry);
    const second = bind();
    const secondModule = register(second, entry);
    expect(secondModule.url).not.toBe(firstModule.url);
    await first.dispose();
    register(second, entry);
  });
});
