#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
// Discovers and runs bundled plugin package asset hooks.
import { collectSourceCheckoutPluginBuildEntries } from "./lib/bundled-plugin-build-entries.mjs";
import { assertRealOutputRoot } from "./lib/output-root-guard.mjs";
import { runPluginAssetCommand } from "./lib/plugin-asset-command.mts";
import { isRecord } from "./lib/record-shared.mjs";
import { resolveRepoRoot } from "./lib/repo-root.mjs";
import { listGeneratedExtensionAssetSources } from "./lib/static-extension-assets.mts";
const rootDir = resolveRepoRoot(import.meta.url);
const VALID_PHASES = new Set(["build", "copy", "package"]);

type AssetPhase = "build" | "copy" | "package";
class PluginAssetHookError extends Error {
  readonly exitCode: number;
  constructor(phase: AssetPhase | undefined, exitCode: number) {
    super(`Plugin asset ${phase} hook failed (exit ${exitCode})`);
    this.exitCode = exitCode;
  }
}
type AssetOptions = {
  phase?: AssetPhase;
  plugins?: string[];
  rootDir?: string;
  deferIsolated?: boolean;
};

function isAssetPhase(value: unknown): value is AssetPhase {
  return typeof value === "string" && VALID_PHASES.has(value);
}

async function readJsonFile(filePath: string) {
  const value: unknown = JSON.parse(await fs.readFile(filePath, "utf8"));
  if (!isRecord(value)) {
    throw new Error(`${filePath} must contain a JSON object`);
  }
  return value;
}

async function pathExists(filePath: string) {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function packagePluginAliases(packageName: unknown) {
  if (typeof packageName !== "string") {
    return [];
  }
  const aliases = [packageName];
  const unscopedName = packageName.split("/").at(-1);
  if (unscopedName) {
    aliases.push(unscopedName);
    if (unscopedName.endsWith("-plugin")) {
      aliases.push(unscopedName.slice(0, -"-plugin".length));
    }
  }
  return aliases;
}

async function resolvePluginAliases(pluginDir: string, packageJson: Record<string, unknown>) {
  const aliases = new Set([path.basename(pluginDir), ...packagePluginAliases(packageJson.name)]);
  const manifestPath = path.join(pluginDir, "openclaw.plugin.json");
  if (await pathExists(manifestPath)) {
    const manifest = await readJsonFile(manifestPath);
    if (typeof manifest.id === "string" && manifest.id) {
      aliases.add(manifest.id);
    }
  }
  return aliases;
}

function resolveAssetCommand(packageJson: Record<string, unknown>, phase: AssetPhase) {
  const assetScripts = isRecord(packageJson.openclaw)
    ? packageJson.openclaw.assetScripts
    : undefined;
  if (!isRecord(assetScripts)) {
    return null;
  }
  const command = assetScripts[phase];
  return typeof command === "string" && command.trim() ? command.trim() : null;
}

/**
 * Reads bundled plugin asset hooks for development builds and release packaging.
 */
export async function readBundledPluginAssetHooks(options: AssetOptions = {}) {
  const repoRoot = options.rootDir ?? rootDir;
  const phase = options.phase;
  if (!isAssetPhase(phase)) {
    throw new Error(`Unsupported bundled plugin asset phase: ${String(phase)}`);
  }
  if (options.deferIsolated && phase !== "build") {
    throw new Error("--defer-isolated requires --phase build");
  }

  const pluginFilters = new Set((options.plugins ?? []).filter(Boolean));
  const generatedSources = new Set(
    options.deferIsolated ? listGeneratedExtensionAssetSources({ rootDir: repoRoot }) : [],
  );
  // Their package builders generate and validate assets after compiling the
  // isolated graph. Browser declarations fingerprint dependencies outside that
  // graph; keep those hooks early, along with untracked source packages.
  const deferredPluginIds = new Set(
    options.deferIsolated
      ? collectSourceCheckoutPluginBuildEntries({ cwd: repoRoot })
          .filter(
            ({ id, isolated }) =>
              isolated && !generatedSources.has(`extensions/${id}/dist/openclaw.plugin.json`),
          )
          .map(({ id }) => id)
      : [],
  );
  const extensionsDir = path.join(repoRoot, "extensions");
  let entries;
  try {
    entries = await fs.readdir(extensionsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const hooks = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || deferredPluginIds.has(entry.name)) {
      continue;
    }
    const pluginDir = path.join(extensionsDir, entry.name);
    const packagePath = path.join(pluginDir, "package.json");
    if (!(await pathExists(packagePath))) {
      continue;
    }

    const packageJson = await readJsonFile(packagePath);
    const aliases = await resolvePluginAliases(pluginDir, packageJson);
    if (pluginFilters.size > 0 && ![...pluginFilters].some((plugin) => aliases.has(plugin))) {
      continue;
    }

    const command = resolveAssetCommand(packageJson, phase);
    if (!command) {
      continue;
    }
    if (
      phase === "package" &&
      !(await pathExists(path.join(repoRoot, "dist", "extensions", entry.name, "package.json")))
    ) {
      continue;
    }

    hooks.push({
      aliases: [...aliases].toSorted((left, right) => left.localeCompare(right)),
      command,
      packageName: packageJson.name,
      phase,
      pluginDir,
      pluginId: aliases.has(entry.name) ? entry.name : ([...aliases][0] ?? entry.name),
    });
  }

  return hooks.toSorted((left, right) => left.pluginDir.localeCompare(right.pluginDir));
}

/**
 * Runs bundled plugin asset hook commands for the selected phase/plugins.
 * Release packagers print machine-readable results on stdout, so hook progress
 * goes to stderr.
 */
export async function runBundledPluginAssetHooks(options: AssetOptions = {}) {
  const phase = options.phase;
  const hooks = await readBundledPluginAssetHooks(options);
  if (hooks.length === 0) {
    const scope = options.plugins?.length ? ` for ${options.plugins.join(", ")}` : "";
    console.error(`No bundled plugin asset ${phase} hooks${scope}; skipping.`);
    return;
  }
  if (phase === "copy" || phase === "package") {
    assertRealOutputRoot(path.join(options.rootDir ?? rootDir, "dist"));
  }

  // Build hooks write only their own package's assets; each is a short compiler
  // process, so run a few at once. Copy hooks stage into dist/ and stay serial.
  const queue = [...hooks];
  let failure = 0;
  const worker = async () => {
    for (let hook = queue.shift(); hook && !failure; hook = queue.shift()) {
      console.error(`[${hook.pluginId}] ${phase}: ${hook.command}`);
      const status = await runPluginAssetCommand({
        command: hook.command,
        cwd: hook.pluginDir,
        pluginId: hook.pluginId,
        phase: hook.phase,
      }).catch((error: unknown) => {
        failure ||= 1;
        throw error;
      });
      failure ||= status;
    }
  };
  // Join every running hook before reporting, so no child outlives the step.
  const settled = await Promise.allSettled(
    Array.from({ length: phase === "build" ? 4 : 1 }, worker),
  );
  const rejected = settled.find((result) => result.status === "rejected");
  if (rejected) {
    throw rejected.reason;
  }
  if (failure !== 0) {
    throw new PluginAssetHookError(phase, failure);
  }
}

/**
 * Lists declared generated source-tree outputs that differ from the committed
 * bytes. Committed buildOutputs must match a fresh hook run; PR node-test
 * selection skips extension suites for packages-only diffs, so this check is
 * the guard that keeps upstream changes from landing stale committed bundles.
 */
export function listStaleGeneratedPluginAssets(options: Pick<AssetOptions, "rootDir"> = {}) {
  const repoRoot = options.rootDir ?? rootDir;
  const sources = listGeneratedExtensionAssetSources({ rootDir: repoRoot });
  if (sources.length === 0) {
    return [];
  }
  for (const source of sources) {
    if (!statSync(path.join(repoRoot, source), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Plugin asset build did not produce a declared file: ${source}`);
    }
  }
  const result = spawnSync("git", ["status", "--porcelain", "--", ...sources], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    throw new Error(
      `git status failed for generated plugin assets: ${result.stderr?.trim() || result.status}`,
    );
  }
  return result.stdout
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
    .toSorted((left, right) => left.localeCompare(right));
}

/**
 * Parses `--phase`, repeated `--plugin`, and `--check` flags for asset hook scripts.
 */
export function parseBundledPluginAssetArgs(argv: string[]) {
  const args = [...argv];
  const plugins: string[] = [];
  let phase: string | null = null;
  let check = false;
  let deferIsolated = false;

  while (args.length > 0) {
    const arg = args.shift();
    if (arg === "--phase") {
      phase = args.shift() ?? null;
      continue;
    }
    if (arg?.startsWith("--phase=")) {
      phase = arg.slice("--phase=".length);
      continue;
    }
    if (arg === "--plugin") {
      const plugin = args.shift();
      if (plugin) {
        plugins.push(plugin);
      }
      continue;
    }
    if (arg?.startsWith("--plugin=")) {
      plugins.push(arg.slice("--plugin=".length));
      continue;
    }
    if (arg === "--check") {
      check = true;
      continue;
    }
    if (arg === "--defer-isolated") {
      deferIsolated = true;
      continue;
    }
    throw new Error(`Unknown bundled plugin asset argument: ${String(arg)}`);
  }

  if (!isAssetPhase(phase)) {
    throw new Error(`Expected --phase ${[...VALID_PHASES].join("|")}`);
  }
  // The stale-asset scan covers every declared buildOutput, so a filtered run
  // would fail on drift it never rebuilt; keep check runs whole-repo.
  if (check && phase !== "build") {
    throw new Error("--check requires --phase build");
  }
  if (check && plugins.length > 0) {
    throw new Error("--check cannot be combined with --plugin filters");
  }
  if (deferIsolated && (check || phase !== "build")) {
    throw new Error("--defer-isolated requires --phase build without --check");
  }

  return { check, phase, plugins, ...(deferIsolated ? { deferIsolated } : {}) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const args = parseBundledPluginAssetArgs(process.argv.slice(2));
    await runBundledPluginAssetHooks(args);
    if (args.check) {
      const stale = listStaleGeneratedPluginAssets();
      if (stale.length > 0) {
        console.error("Generated bundled plugin assets differ from the committed bytes:");
        for (const source of stale) {
          console.error(`  - ${source}`);
        }
        console.error("Rebuild with `pnpm plugins:assets:build` and commit the regenerated files.");
        process.exit(1);
      }
      console.log(
        "Declared plugin asset files exist and tracked outputs match the committed bytes.",
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(error instanceof PluginAssetHookError ? error.exitCode : 1);
  }
}
