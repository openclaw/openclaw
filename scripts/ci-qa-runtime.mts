import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { createSync, extractSync, listSync } from "tar";
import { listCacheFiles, portableRelativePath } from "./lib/build-artifact-cache.mts";
import { BUNDLED_PLUGIN_BUILD_ENV_NAMES } from "./lib/bundled-plugin-build-entries.mjs";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { withDistArtifactOwnership } from "./lib/dist-artifact-ownership.mts";
import {
  collectPackageDistImports,
  collectPackageDistImportErrors,
} from "./lib/package-dist-imports.mjs";
import { resolveRunNodeInputSignature } from "./lib/run-node-input-state.mts";
import { listGeneratedExtensionAssetOutputs } from "./lib/static-extension-assets.mts";
import { TSDOWN_PACKAGE_OUTPUT_ROOTS } from "./lib/tsdown-output-roots.mts";
import { collectPackageDistRuntimeOutputs } from "./lib/workspace-package-entries.mts";
import { protocolValidatorOutputs } from "./prepare-protocol-validators.mjs";
import { resolveRunNodePreparation } from "./run-node.mts";

const archiveDirectory = ".artifacts/ci-qa-runtime";
const maxArchiveBytes = 256 * 1024 * 1024;
const maxExpandedBytes = 1024 * 1024 * 1024;
const maxEntries = 100_000;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function outputRoots(root: string) {
  const roots = [
    "dist",
    "dist-runtime",
    ...TSDOWN_PACKAGE_OUTPUT_ROOTS,
    ...protocolValidatorOutputs,
    // Static inputs are already copied to dist; retain the checkout and local install.
    ...listGeneratedExtensionAssetOutputs({ rootDir: root }).filter(
      (entry) => !entry.split("/").includes("node_modules"),
    ),
  ].toSorted();
  return roots.filter((entry) => !roots.some((parent) => entry.startsWith(`${parent}/`)));
}

function identity(root: string, env: NodeJS.ProcessEnv) {
  if (env.OPENCLAW_BUILD_PRIVATE_QA !== "1") {
    throw new Error("QA runtime sharing requires the private QA build environment");
  }
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
  const sha = head.stdout?.trim();
  if (head.status !== 0 || !/^[a-f0-9]{40}$/u.test(sha ?? "")) {
    throw new Error("QA runtime sharing requires a resolved checkout revision");
  }
  const deps = { cwd: root, distRoot: path.join(root, "dist"), env, fs, spawnSync };
  const build = resolveRunNodeInputSignature(deps, "build");
  const runtime = resolveRunNodeInputSignature(deps, "runtime");
  if (
    !build ||
    !runtime ||
    !env.GITHUB_RUN_ID ||
    !env.GITHUB_RUN_ATTEMPT ||
    !env.GITHUB_REPOSITORY
  ) {
    throw new Error("QA runtime sharing requires verified inputs and a workflow attempt");
  }
  return {
    version: 1,
    profile: "private-qaRuntime",
    repository: env.GITHUB_REPOSITORY,
    run: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
    sha,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    buildEnv: BUNDLED_PLUGIN_BUILD_ENV_NAMES.map((key) => [key, env[key] ?? ""]),
    build,
    runtime,
  };
}

function requirePrepared(root: string, env: NodeJS.ProcessEnv) {
  const preparation = resolveRunNodePreparation(root, env, { allowEquivalentInputs: true });
  if (preparation.build || preparation.runtime) {
    throw new Error(`QA runtime requires native preparation: ${JSON.stringify(preparation)}`);
  }
}

function requireWorkspaceRuntime(root: string, outputsRoot = root, archivedFiles?: string[]) {
  const packageJsons = new Map<string, string>();
  for (const output of TSDOWN_PACKAGE_OUTPUT_ROOTS) {
    const packageDir = path.posix.dirname(output);
    const manifestPath = `${packageDir}/package.json`;
    const contents = fs.readFileSync(path.join(root, manifestPath), "utf8");
    packageJsons.set(manifestPath, contents);
    for (const target of collectPackageDistRuntimeOutputs(JSON.parse(contents))) {
      const file = `${packageDir}/${target}`;
      if (!fs.lstatSync(path.join(outputsRoot, file), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Workspace runtime is missing required output: ${file}`);
      }
    }
  }
  const files =
    archivedFiles ??
    listCacheFiles(outputsRoot, outputRoots(root), fs).map((file) =>
      portableRelativePath(outputsRoot, file),
    );
  const packageFiles = files.filter((file) =>
    TSDOWN_PACKAGE_OUTPUT_ROOTS.some((output) => file.startsWith(`${output}/`)),
  );
  const readText = (file: string) =>
    packageJsons.get(file) ?? fs.readFileSync(path.join(outputsRoot, file), "utf8");
  const imports = collectPackageDistImports({ files: packageFiles, readText, packageJsons });
  const errors = collectPackageDistImportErrors({
    files: [...files, ...packageJsons.keys()],
    imports,
    packageJsons,
  });
  if (errors.length) {
    throw new Error(`Workspace runtime has unresolved imports: ${errors.slice(0, 5).join("; ")}`);
  }
}

export function packQaRuntime(root: string, env: NodeJS.ProcessEnv) {
  requirePrepared(root, env);
  const inputs = identity(root, env);
  const roots = outputRoots(root);
  if (roots.some((entry) => !fs.existsSync(path.join(root, entry)))) {
    throw new Error("QA runtime is missing required outputs");
  }
  requireWorkspaceRuntime(root);
  const directory = path.join(root, archiveDirectory);
  fs.mkdirSync(directory, { recursive: true });
  const archive = path.join(directory, "runtime.tgz");
  createSync({ cwd: root, file: archive, gzip: true, portable: true }, roots);
  if (fs.statSync(archive).size > maxArchiveBytes) {
    throw new Error("QA runtime archive exceeds the transfer budget");
  }
  fs.writeFileSync(
    path.join(directory, "manifest.json"),
    JSON.stringify({ inputs, roots, sha256: digest(fs.readFileSync(archive)) }),
  );
  console.log(`Prepared private QA runtime: ${roots.length} output roots`);
}

export function restoreQaRuntime(root: string, env: NodeJS.ProcessEnv) {
  const directory = path.join(root, archiveDirectory);
  const manifestFile = path.join(directory, "manifest.json");
  if (fs.statSync(manifestFile).size > 64 * 1024) {
    throw new Error("QA runtime manifest exceeds the transfer budget");
  }
  const manifest: unknown = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  if (
    !manifest ||
    typeof manifest !== "object" ||
    !("inputs" in manifest) ||
    !("roots" in manifest) ||
    !("sha256" in manifest)
  ) {
    throw new Error("Invalid QA runtime manifest");
  }
  const allowedRoots = new Set(outputRoots(root));
  if (
    JSON.stringify(manifest.inputs) !== JSON.stringify(identity(root, env)) ||
    !Array.isArray(manifest.roots) ||
    manifest.roots.length !== allowedRoots.size ||
    manifest.roots.some(
      (entry: unknown) => typeof entry !== "string" || !allowedRoots.has(entry),
    ) ||
    new Set(manifest.roots).size !== manifest.roots.length
  ) {
    throw new Error("QA runtime does not match this checkout, toolchain and workflow attempt");
  }
  const roots: string[] = manifest.roots;
  const archive = path.join(directory, "runtime.tgz");
  if (fs.statSync(archive).size > maxArchiveBytes) {
    throw new Error("QA runtime archive digest or size is invalid");
  }
  const compressed = fs.readFileSync(archive);
  if (digest(compressed) !== manifest.sha256) {
    throw new Error("QA runtime archive digest or size is invalid");
  }
  // Bound inflation itself; tar's entry callback runs after synchronous decompression.
  const input = gunzipSync(compressed, { maxOutputLength: maxExpandedBytes });
  // The tar reader detects compressed input too; prevent a nested layer from growing.
  const tarInput = { input, strict: true, maxDecompressionRatio: 1 };
  let bytes = 0;
  const entries = new Map<string, string>();
  listSync({
    ...tarInput,
    onEntry(entry) {
      const name = entry.path.replace(/\/$/u, "");
      bytes += entry.size;
      if (
        path.posix.normalize(name) !== name ||
        name.startsWith("/") ||
        name.includes("\\") ||
        name.split("/").some((part) => part === ".." || part === ".git") ||
        !roots.some((output) => name === output || name.startsWith(`${output}/`)) ||
        !["File", "Directory", "SymbolicLink"].includes(entry.type) ||
        entries.has(name) ||
        entries.size >= maxEntries ||
        bytes > maxExpandedBytes
      ) {
        throw new Error("QA runtime archive contains an invalid output");
      }
      if (entry.type === "SymbolicLink") {
        if (typeof entry.linkpath !== "string") {
          throw new Error("QA runtime archive contains a link without a target");
        }
        const target = path.posix.normalize(
          path.posix.join(path.posix.dirname(name), entry.linkpath),
        );
        if (
          path.posix.isAbsolute(entry.linkpath) ||
          entry.linkpath.includes("\\") ||
          target === ".." ||
          target.startsWith("../") ||
          target.split("/").includes(".git")
        ) {
          throw new Error("QA runtime archive contains an escaping link");
        }
      }
      entries.set(name, entry.type);
    },
  });
  for (const name of entries.keys()) {
    let parent = path.posix.dirname(name);
    while (parent !== ".") {
      if (entries.get(parent) === "SymbolicLink") {
        throw new Error("QA runtime archive writes through a link");
      }
      parent = path.posix.dirname(parent);
    }
  }
  if (roots.some((output) => !entries.has(output))) {
    throw new Error("QA runtime archive omits a declared output root");
  }
  const staging = fs.mkdtempSync(path.join(directory, "restore-"));
  const installed: Array<{ destination: string; backup: string; existed: boolean }> = [];
  let accepted = false;
  try {
    extractSync({ ...tarInput, cwd: staging });
    requireWorkspaceRuntime(
      root,
      staging,
      [...entries].filter(([, type]) => type !== "Directory").map(([file]) => file),
    );
    for (const [index, output] of roots.entries()) {
      const destination = path.join(root, output);
      let parent = path.dirname(destination);
      while (parent !== root) {
        if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new Error("QA runtime output parent is a link");
        }
        parent = path.dirname(parent);
      }
      const backup = path.join(staging, `backup-${index}`);
      const existed = Boolean(fs.lstatSync(destination, { throwIfNoEntry: false }));
      if (existed) {
        fs.renameSync(destination, backup);
      }
      installed.push({ destination, backup, existed });
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.renameSync(path.join(staging, output), destination);
    }
    requirePrepared(root, env);
    accepted = true;
    console.log(`Restored and admitted private QA runtime: ${entries.size} entries`);
  } finally {
    if (!accepted) {
      for (const { destination, backup, existed } of installed.toReversed()) {
        fs.rmSync(destination, { recursive: true, force: true });
        if (existed) {
          fs.renameSync(backup, destination);
        }
      }
    }
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  const root = fs.realpathSync(process.cwd());
  await withDistArtifactOwnership(root, async () => {
    const operation = process.argv[2];
    if (operation === "pack") {
      packQaRuntime(root, process.env);
    } else if (operation === "restore") {
      try {
        restoreQaRuntime(root, process.env);
        if (process.env.GITHUB_OUTPUT) {
          fs.appendFileSync(process.env.GITHUB_OUTPUT, "restored=true\n");
        }
      } catch (error) {
        console.log(`Private QA runtime unavailable; building locally: ${String(error)}`);
      }
    } else {
      throw new Error("Choose pack or restore");
    }
  });
}
