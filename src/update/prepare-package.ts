import fs from "node:fs/promises";
import path from "node:path";
import { satisfies } from "semver";
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { extractArchive, inspectTarArchive, readArchiveEntry } from "../infra/archive.js";
import { formatErrorMessage } from "../infra/errors.js";
import { withInstallWorkspace } from "../infra/install-source-utils.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { npmInstallScriptsAllowArgs, resolveNpmLifecyclePolicy } from "../infra/update-global.js";
import {
  readPackageManagerProbeValue,
  resolveNpmGlobalPrefixLayoutFromPrefix,
} from "../infra/update-npm-prefix.js";
import { runCommandWithTimeout } from "../process/exec.js";
import type { PrepareResult } from "./prepare-git.js";

const PROJECT_ONLY_INSTALL_SCRIPTS = [
  "prepublish",
  "preprepare",
  "prepare",
  "postprepare",
] as const;

export async function preparePackage(params: {
  spec: string;
  archivePath?: string;
  staging: string;
  npm: string[];
  node: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  onStep?: (name: string, status: "in_progress" | "completed") => void | Promise<void>;
}): Promise<PrepareResult> {
  const releaseRoot = path.join(params.staging, "openclaw");
  const deadline = Date.now() + params.timeoutMs;
  const baseEnv = params.env ?? process.env;
  const bun =
    isBunRuntime(params.node) ||
    (params.node === process.execPath && Boolean(process.versions.bun));
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: `${path.dirname(params.node)}${path.delimiter}${baseEnv.PATH ?? ""}`,
  };
  // The old updater's marker makes Windows postinstall enter its migration path.
  delete env.OPENCLAW_UPDATE_IN_PROGRESS;
  if (!bun) {
    // Workspace selectors and module search paths belong to the invoking project.
    for (const key of Object.keys(env)) {
      if (/^(?:node_path|npm_config_(?:workspaces?|include_workspace_root))$/i.test(key)) {
        delete env[key];
      }
    }
  }
  const run = async (argv: string[], cwd: string) => {
    const result = await runCommandWithTimeout(argv, {
      cwd,
      baseEnv: env,
      timeoutMs: Math.max(1, deadline - Date.now()),
      killProcessTree: true,
    });
    if (result.code !== 0 || result.killed || result.signal) {
      throw new Error(result.stderr || result.stdout || `${argv[0]} exited ${result.code}`);
    }
    return result.stdout;
  };
  let reason = "package-install-failed";
  try {
    await fs.mkdir(params.staging, { recursive: true });
    await params.onStep?.("pack", "in_progress");
    let archivePath = params.archivePath;
    if (!archivePath) {
      await run(
        [...params.npm, "pack", params.spec, "--ignore-scripts", "--quiet"],
        params.staging,
      );
      // The owned staging directory, not npm's potentially large/truncated stdout, owns the archive.
      const packages = (await fs.readdir(params.staging, { withFileTypes: true })).filter(
        (entry) => entry.isFile() && entry.name.endsWith(".tgz"),
      );
      const archive = packages[0];
      if (packages.length !== 1 || !archive) {
        throw new Error("npm pack did not produce one package archive.");
      }
      archivePath = path.join(params.staging, archive.name);
    }
    const manifestPath = path.join(releaseRoot, "package.json");
    let manifestBytes: Buffer;
    const archive = { archivePath, timeoutMs: Math.max(1, deadline - Date.now()) };
    if (bun) {
      await fs.mkdir(releaseRoot);
      await extractArchive({
        ...archive,
        destDir: releaseRoot,
        kind: "tar",
        stripComponents: 1,
        tarGzip: true,
        durable: false,
      });
      manifestBytes = await fs.readFile(manifestPath);
      await fs.rm(archivePath);
    } else {
      // Admit the whole archive before npm can run any package's install scripts.
      // npm strips the first component, so all admitted entries must share the manifest's root.
      await inspectTarArchive({
        ...archive,
        entryFilter: ({ path: entry }) =>
          entry === "package" || entry.startsWith("package/") ? "extract" : "skip",
      });
      manifestBytes = await readArchiveEntry(archivePath, "package/package.json", {
        maxBytes: 1024 * 1024,
      });
    }
    await params.onStep?.("pack", "completed");
    const manifest: {
      name?: string;
      version?: string;
      engines?: { node?: string };
      devDependencies?: unknown;
      workspaces?: unknown;
      scripts?: Record<string, string>;
    } = JSON.parse(manifestBytes.toString("utf8"));
    if (manifest.name !== "openclaw") {
      throw new Error("Prepared archive is not the openclaw package.");
    }
    const version = typeof manifest.version === "string" ? manifest.version.trim() : "";
    if (!version) {
      throw new Error("Prepared package has no package version.");
    }
    // Bun is admitted by its SQLite capability contract in preflight, not engines.node.
    if (!bun && manifest.engines?.node) {
      const runtime = await runCommandWithTimeout([params.node, "--version"], {
        baseEnv: env,
        timeoutMs: Math.max(1, deadline - Date.now()),
        killProcessTree: true,
      });
      if (
        runtime.code !== 0 ||
        runtime.killed ||
        runtime.signal ||
        !satisfies(runtime.stdout.trim(), manifest.engines.node, { includePrerelease: true })
      ) {
        reason = "node-engine-mismatch";
        throw new Error(
          `The new release requires Node ${manifest.engines.node}; the service uses ${runtime.stdout.trim() || params.node}. Upgrade the service's Node and retry.`,
        );
      }
    }
    await params.onStep?.("install", "in_progress");
    if (bun) {
      // Root dev peers and checkout workspaces do not belong to the published runtime.
      // Preserve runtime install scripts, but not development/prepare hooks.
      let changed =
        Object.hasOwn(manifest, "devDependencies") || Object.hasOwn(manifest, "workspaces");
      delete manifest.devDependencies;
      delete manifest.workspaces;
      for (const name of PROJECT_ONLY_INSTALL_SCRIPTS) {
        if (manifest.scripts && Object.hasOwn(manifest.scripts, name)) {
          delete manifest.scripts[name];
          changed = true;
        }
      }
      if (changed) {
        await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      }
      // Bun also imports checkout workspaces from pnpm's configuration.
      await fs.rm(path.join(releaseRoot, "pnpm-workspace.yaml"), { force: true });
      // Bun rejects --production with --trust.
      await run([params.node, "install", "--trust"], releaseRoot);
    } else {
      // A global install in our private prefix keeps all dependencies under the package.
      // Installing in the extracted project instead lets npm replace its bundled bytes.
      const prefix = path.join(params.staging, "npm-prefix");
      await fs.mkdir(prefix);
      const npmVersion = readPackageManagerProbeValue(
        await run([...params.npm, "--version"], prefix),
      );
      const policy = resolveNpmLifecyclePolicy(npmVersion);
      if (!policy) {
        throw new Error("Unable to determine the npm version for package installation.");
      }
      if (process.platform === "win32" && satisfies(npmVersion, "12.0.0 - 12.0.2")) {
        throw new Error(
          `npm ${npmVersion} on Windows silently skips install scripts for local archives. Upgrade npm to 12.2.1 or later and retry.`,
        );
      }
      // Only the default global npmrc moves with --prefix. Use two synthetic paths outside
      // staging: npm rejects release UUIDs in config-get output as possible secrets.
      const probePrefix = path.join(
        path.parse(path.resolve(prefix)).root,
        "openclaw-npm-config-probe",
      );
      const globalConfigAt = async (location: string) =>
        readPackageManagerProbeValue(
          await run(
            [...params.npm, "config", "get", "globalconfig", "--global", "--prefix", location],
            prefix,
          ),
        );
      let globalConfig = await globalConfigAt(probePrefix);
      if (
        globalConfig === path.join(probePrefix, "etc", "npmrc") &&
        (await globalConfigAt(path.join(probePrefix, "other"))) !== globalConfig
      ) {
        // A global npmrc can set prefix itself. Ask for the prefix *before* loading that file.
        const ownerPrefix = readPackageManagerProbeValue(
          await run(
            [...params.npm, "prefix", "--global", "--globalconfig", path.join(prefix, "no-npmrc")],
            prefix,
          ),
        );
        globalConfig = path.join(ownerPrefix, "etc", "npmrc");
      }
      const install = (spec: string) =>
        run(
          [
            ...params.npm,
            "install",
            "--global",
            "--prefix",
            prefix,
            "--globalconfig",
            globalConfig,
            "--omit=dev",
            "--no-fund",
            "--no-audit",
            "--ignore-scripts=false",
            ...npmInstallScriptsAllowArgs(spec, prefix, policy),
            spec,
          ],
          prefix,
        );
      const spec = path.resolve(archivePath);
      if (policy !== "unflagged" && spec.includes(",")) {
        // Commas separate identities in npm's script allowlist. Install the same admitted bytes.
        await withInstallWorkspace("openclaw-update-", async (workspace) => {
          if (workspace.includes(",")) {
            throw new Error(
              "npm needs a private temporary directory without commas to approve the release's install scripts.",
            );
          }
          const copy = path.join(workspace, "openclaw.tgz");
          await fs.copyFile(spec, copy);
          await install(copy);
        });
      } else {
        await install(spec);
      }
      const { globalRoot } = resolveNpmGlobalPrefixLayoutFromPrefix(prefix);
      await fs.rename(path.join(globalRoot, "openclaw"), releaseRoot);
      await fs.rm(prefix, { recursive: true });
      await fs.rm(archivePath);
    }
    await params.onStep?.("install", "completed");
    const buildId = await readBuiltGatewayBuildId(releaseRoot);
    return { ok: true, releaseRoot, version, ...(buildId ? { buildId } : {}) };
  } catch (error) {
    return {
      ok: false,
      reason,
      stderrTail: formatErrorMessage(error).slice(-8192),
    };
  }
}
