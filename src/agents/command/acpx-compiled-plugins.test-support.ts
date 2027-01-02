import fs from "node:fs/promises";
import path from "node:path";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { acpxGeminiFallbackEntrypoints } from "./acpx-gemini-fallback-runtime.test-support.js";

export async function stageCompiledAcpPlugins(
  state: OpenClawTestState,
  pluginIds: readonly ("acpx" | "google")[],
) {
  const packageRoot = state.path("package");
  const pluginsRoot = path.join(packageRoot, "extensions");
  const writeEntry = async (
    file: string,
    entrypoint: keyof typeof acpxGeminiFallbackEntrypoints,
    exported: string,
  ) => {
    const compiled = resolveRuntimeWorkerUrl(acpxGeminiFallbackEntrypoints[entrypoint]).href;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `export ${exported} from ${JSON.stringify(compiled)};\n`);
  };
  await writeEntry(path.join(packageRoot, "dist/plugins/runtime/index.js"), "pluginRuntime", "*");
  for (const pluginId of pluginIds) {
    await writeEntry(path.join(pluginsRoot, pluginId, "index.js"), pluginId, "{ default }");
    await fs.copyFile(
      new URL(`../../../extensions/${pluginId}/openclaw.plugin.json`, import.meta.url),
      path.join(pluginsRoot, pluginId, "openclaw.plugin.json"),
    );
  }
  await fs.mkdir(path.join(packageRoot, "src"));
  await fs.writeFile(
    path.join(packageRoot, "package.json"),
    JSON.stringify({ name: "openclaw", type: "module" }),
  );
  return {
    OPENCLAW_BUNDLED_PLUGINS_DIR: pluginsRoot,
    OPENCLAW_DEV_SOURCE_ROOT: packageRoot,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
  };
}
