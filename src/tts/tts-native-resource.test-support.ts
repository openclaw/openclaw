import fs from "node:fs";
import path from "node:path";
import {
  pluginFixtureConfig,
  writeFixtureJson,
} from "../plugins/loader-fixture-builders.test-support.js";
import type { PluginManifest } from "../plugins/manifest-types.js";

export function writeNativePlugin(dir: string, body: string, manifest: PluginManifest) {
  const { id } = manifest;
  const plugin = { dir, file: path.join(dir, `${id}.cjs`), id };
  fs.writeFileSync(plugin.file, body);
  writeFixtureJson(dir, "openclaw.plugin.json", manifest);
  return { plugin, ...pluginFixtureConfig(plugin) };
}
