import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { isNodeCompilerArg } from "../../node-runtime-env.mjs";
import {
  collectSourceCheckoutPluginBuildEntries,
  hasBundledPluginBuildSelection,
} from "./bundled-plugin-build-entries.mjs";

export function controlUiPluginBuildInputs(repoRoot: string, env: NodeJS.ProcessEnv) {
  const limited = hasBundledPluginBuildSelection(env);
  const sources =
    limited || env.OPENCLAW_CONTROL_UI_REQUIRE_PLUGIN_DISTRIBUTIONS === "1"
      ? collectSourceCheckoutPluginBuildEntries({ cwd: repoRoot, env })
      : undefined;
  const selected = limited && sources ? new Set(sources.map(({ id }) => id)) : undefined;
  const root = path.join(repoRoot, "dist/extensions");
  const directories = fs.existsSync(root)
    ? fs
        .readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && (!selected || selected.has(entry.name)))
        .map((entry) => entry.name)
    : [];
  return { sources, directories };
}

export async function prepareControlUiSettings(
  repoRoot: string,
  scripts = path.resolve(import.meta.dirname, ".."),
  signal?: AbortSignal,
): Promise<void> {
  if (!fs.existsSync(path.join(repoRoot, "extensions"))) {
    return;
  }
  const { runDistArtifactChild }: typeof import("./dist-artifact-ownership.mts") = createRequire(
    import.meta.url,
  )(path.join(scripts, "lib/dist-artifact-ownership.mts"));
  const status = await runDistArtifactChild(
    repoRoot,
    path.join(scripts, "build-plugin-control-ui.mts"),
    ["--prepare-settings", repoRoot],
    // The child starts on this runtime, past any PATH node shim: keep its compiler flags.
    { signal, execArgv: process.execArgv.filter(isNodeCompilerArg) },
  );
  if (status !== 0) {
    throw new Error(`Control UI Settings preparation failed (exit ${status})`);
  }
}
