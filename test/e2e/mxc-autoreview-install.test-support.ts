import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import mxcPackage from "../../extensions/mxc/package.json" with { type: "json" };
import { readArchiveEntry } from "../../src/infra/archive.js";
import { isPathInside } from "../../src/infra/path-guards.js";
import { buildPluginCapabilitySummary } from "../../src/plugins/capability-summary.js";
import { resolvePluginNpmProjectsDir } from "../../src/plugins/install-paths.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "../../src/plugins/installed-plugin-index-records.js";
import { loadPluginManifest, PLUGIN_MANIFEST_FILENAME } from "../../src/plugins/manifest.js";

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

export async function installMxcCandidate(stateDir: string, scratch: string): Promise<void> {
  const sourceDir = path.join(repoRoot, "extensions", "mxc");
  const stagedDir = path.join(scratch, "mxc");
  const outputDir = path.join(scratch, "pack");
  await fs.cp(sourceDir, stagedDir, {
    recursive: true,
    filter: (source) => {
      const topLevel = path.relative(sourceDir, source).split(path.sep)[0];
      return topLevel !== "dist" && topLevel !== "node_modules";
    },
  });
  await fs.mkdir(outputDir);
  await run(
    process.execPath,
    [
      "--import",
      "./scripts/tsx.mjs",
      "scripts/lib/plugin-npm-build-and-pack.mts",
      stagedDir,
      outputDir,
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, OPENCLAW_PLUGIN_NPM_BUNDLE_DEPENDENCIES: "1" },
      timeout: 150_000,
      maxBuffer: 2 * 1024 * 1024,
    },
  );
  const tarballName = `openclaw-mxc-sandbox-${mxcPackage.version}.tgz`;
  assert.deepEqual(await fs.readdir(outputDir), [tarballName]);
  const archive = path.join(outputDir, tarballName);
  const manifestBytes = await readArchiveEntry(archive, `package/${PLUGIN_MANIFEST_FILENAME}`, {
    maxBytes: 256 * 1024,
  });
  await fs.writeFile(path.join(outputDir, PLUGIN_MANIFEST_FILENAME), manifestBytes, { flag: "wx" });
  const loaded = loadPluginManifest(outputDir);
  if (!loaded.ok) {
    throw new Error(loaded.error);
  }
  assert.equal(loaded.manifest.id, "mxc");
  assert.deepEqual(loaded.manifest.configContracts?.dangerousFlags, [
    { path: "network", equals: "default" },
  ]);
  const { declared } = buildPluginCapabilitySummary({
    manifest: loaded.manifest,
    origin: "global",
  });
  assert.deepEqual(
    Object.entries(declared).filter(([, values]) => values.length),
    [["dangerousConfigFlags", ["network"]]],
  );
  const digest = createHash("sha512");
  for await (const chunk of createReadStream(archive)) {
    digest.update(chunk);
  }
  const integrity = `sha512-${digest.digest("base64")}`;
  await run(
    process.execPath,
    [
      "openclaw.mjs",
      "plugins",
      "install",
      "--force",
      "--accept-capabilities",
      `npm-pack:${archive}`,
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
      },
      timeout: 90_000,
      maxBuffer: 128_000,
    },
  );
  const record = (await readPersistedInstalledPluginIndexInstallRecordsAsync({ stateDir }))?.mxc;
  assert.ok(record?.installPath, "Missing managed MXC installation");
  assert.equal(record.source, "npm");
  assert.equal(record.artifactKind, "npm-pack");
  assert.equal(record.sourcePath, archive);
  assert.equal(record.resolvedName, mxcPackage.name);
  assert.equal(record.resolvedVersion, mxcPackage.version);
  assert.equal(record.npmIntegrity, integrity);
  assert.deepEqual(record.acceptedSurface, declared);
  const installDir = await fs.realpath(record.installPath);
  assert.ok(
    isPathInside(
      await fs.realpath(resolvePluginNpmProjectsDir(path.join(stateDir, "npm"))),
      installDir,
    ),
  );
  const sdkManifest = createRequire(path.join(installDir, "package.json")).resolve(
    "@microsoft/mxc-sdk/package.json",
  );
  assert.equal(
    await fs.realpath(sdkManifest),
    path.join(installDir, "node_modules", "@microsoft", "mxc-sdk", "package.json"),
  );
  const sdk = JSON.parse(await fs.readFile(sdkManifest, "utf8")) as {
    name?: string;
    version?: string;
  };
  assert.equal(sdk.name, "@microsoft/mxc-sdk");
  assert.equal(sdk.version, mxcPackage.dependencies["@microsoft/mxc-sdk"]);
}
