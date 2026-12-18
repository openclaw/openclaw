import fs from "node:fs";
import path from "node:path";
import { tryReadJsonSync } from "../infra/json-files.js";
import { NON_PACKAGED_BUNDLED_PLUGIN_DIRS } from "../shared/non-packaged-plugin-dirs.js";
import { listBundledPluginMetadata } from "./bundled-plugin-metadata.js";

function collectRootPackageExcludedRuntimeSidecarPluginDirs(rootDir: string): Set<string> {
  const packageJsonPath = path.join(rootDir, "package.json");
  const packageJson = tryReadJsonSync<{ files?: unknown }>(packageJsonPath);
  if (!Array.isArray(packageJson?.files)) {
    return new Set();
  }
  const excluded = new Set<string>();
  for (const entry of packageJson.files) {
    if (typeof entry !== "string") {
      continue;
    }
    const match = /^!dist\/extensions\/([^/]+)\/\*\*$/u.exec(entry);
    if (match?.[1]) {
      excluded.add(match[1]);
    }
  }
  return excluded;
}

function collectBundledRuntimeSidecarPaths(rootDir: string): readonly string[] {
  const excludedRuntimeSidecarPluginDirs = new Set([
    ...NON_PACKAGED_BUNDLED_PLUGIN_DIRS,
    ...collectRootPackageExcludedRuntimeSidecarPluginDirs(rootDir),
  ]);
  return listBundledPluginMetadata({
    rootDir,
    includeChannelConfigs: false,
  })
    .filter((entry) => !excludedRuntimeSidecarPluginDirs.has(entry.dirName))
    .flatMap((entry) =>
      (entry.runtimeSidecarArtifacts ?? []).map((artifact) =>
        ["dist", "extensions", entry.dirName, artifact].join("/"),
      ),
    )
    .toSorted((left, right) => left.localeCompare(right));
}

export async function writeBundledRuntimeSidecarPathBaseline(params: {
  repoRoot: string;
  check: boolean;
}): Promise<{ changed: boolean; jsonPath: string }> {
  const jsonPath = path.join(
    params.repoRoot,
    "scripts",
    "lib",
    "bundled-runtime-sidecar-paths.json",
  );
  const expectedJson = `${JSON.stringify(
    collectBundledRuntimeSidecarPaths(params.repoRoot),
    null,
    2,
  )}\n`;
  const currentJson = fs.existsSync(jsonPath) ? fs.readFileSync(jsonPath, "utf8") : "";
  const changed = currentJson !== expectedJson;

  if (!params.check && changed) {
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    fs.writeFileSync(jsonPath, expectedJson, "utf8");
  }

  return { changed, jsonPath };
}
