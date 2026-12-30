import os from "node:os";
import path from "node:path";

export function resolveRepoBundledPluginEnv(bundledPluginsDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    OPENCLAW_STATE_DIR: path.join(os.tmpdir(), "openclaw-repo-bundled-plugin-state"),
    OPENCLAW_BUNDLED_PLUGINS_DIR: bundledPluginsDir,
  };
}
