import { fileURLToPath } from "node:url";
import { loadPluginInstanceForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterAll, aroundEach, beforeAll } from "vitest";

/** These suites invoke callbacks directly rather than through the plugin registry. */
export function useCodexInvocationScope() {
  let plugin: Awaited<ReturnType<typeof loadPluginInstanceForTest>>;
  beforeAll(async () => {
    plugin = await loadPluginInstanceForTest({
      pluginId: "codex",
      config: {
        plugins: {
          enabled: true,
          allow: ["codex"],
          load: { paths: [fileURLToPath(new URL("../", import.meta.url))] },
          entries: { codex: { enabled: true } },
        },
      },
    });
  });
  aroundEach((runTest) => plugin.run(runTest));
  afterAll(() => plugin?.dispose());
}
