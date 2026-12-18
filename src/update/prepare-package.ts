import fs from "node:fs/promises";
import path from "node:path";
import { satisfies } from "semver";
import { withNodeRuntimePath } from "../../node-runtime-env.mjs";
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { extractArchive, inspectTarArchive, readArchiveEntry } from "../infra/archive.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveNodeRuntimeExecutableAsync } from "../infra/node-runtime-executable.js";
import { renameStagedNpmPackageRoot } from "../infra/package-update-filesystem.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { npmInstallScriptsAllowArgs, resolveNpmLifecyclePolicy } from "../infra/update-global.js";
import {
  readPackageManagerProbeValue,
  resolveNpmGlobalPrefixLayoutFromPrefix,
} from "../infra/update-npm-prefix.js";
import { runCommandWithTimeout } from "../process/exec.js";
import type { PrepareResult } from "./prepare-git.js";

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
  delete env.OPENCLAW_UPDATE_IN_PROGRESS;
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) {
      throw new Error("Update preparation exceeded its deadline.");
    }
    return ms;
  };
  const run = async (argv: string[], cwd: string, commandEnv = env) => {
    const result = await runCommandWithTimeout(argv, {
      cwd,
      baseEnv: commandEnv,
      timeoutMs: remaining(),
      killProcessTree: true,
    });
    if (result.code !== 0 || result.killed || result.signal) {
      throw new Error(result.stderr || result.stdout || `${argv[0]} exited ${result.code}`);
    }
    return result.stdout;
  };
  let reason = "package-install-failed";
  try {
    await params.onStep?.("pack", "in_progress");
    let archivePath = params.archivePath;
    if (!archivePath) {
      await run(
        [
          ...params.npm,
          "pack",
          params.spec,
          "--ignore-scripts",
          "--quiet",
          "--no-dry-run",
          "--pack-destination=.",
        ],
        params.staging,
      );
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
    const archive = { archivePath, timeoutMs: remaining() };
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
      await inspectTarArchive(archive);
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
    if (!bun && manifest.engines?.node) {
      const runtime = await runCommandWithTimeout([params.node, "--version"], {
        baseEnv: env,
        timeoutMs: remaining(),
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
      let changed =
        Object.hasOwn(manifest, "devDependencies") || Object.hasOwn(manifest, "workspaces");
      delete manifest.devDependencies;
      delete manifest.workspaces;
      const projectOnlyScripts = ["prepublish", "preprepare", "prepare", "postprepare"];
      for (const name of projectOnlyScripts) {
        if (manifest.scripts && Object.hasOwn(manifest.scripts, name)) {
          delete manifest.scripts[name];
          changed = true;
        }
      }
      if (changed) {
        await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      }
      await fs.rm(path.join(releaseRoot, "pnpm-workspace.yaml"), { force: true });
      const lifecycleNode = await resolveNodeRuntimeExecutableAsync({
        env,
        pathCommand: true,
        deadline,
      });
      await run(
        [params.node, "install", "--trust"],
        releaseRoot,
        lifecycleNode ? withNodeRuntimePath(env, lifecycleNode) : env,
      );
    } else {
      const prefix = path.join(params.staging, "npm-prefix");
      await fs.mkdir(prefix);
      const probe = async (...args: string[]) =>
        readPackageManagerProbeValue(await run([...params.npm, ...args], prefix));
      const npmVersion = await probe("--version");
      const policy = resolveNpmLifecyclePolicy(npmVersion);
      if (!policy) {
        throw new Error("Unable to determine the npm version for package installation.");
      }
      if (process.platform === "win32" && satisfies(npmVersion, "12.0.0 - 12.0.2")) {
        throw new Error(
          `npm ${npmVersion} on Windows silently skips install scripts for local archives. Upgrade npm to 12.1.0 or later and retry.`,
        );
      }
      const probePrefix = path.join(
        path.parse(path.resolve(prefix)).root,
        "openclaw-npm-config-probe",
      );
      const globalConfigAt = (location: string) =>
        probe("config", "get", "globalconfig", "--global", "--prefix", location);
      let globalConfig = await globalConfigAt(probePrefix);
      if (
        globalConfig === path.join(probePrefix, "etc", "npmrc") &&
        (await globalConfigAt(path.join(probePrefix, "other"))) !== globalConfig
      ) {
        const noConfig = path.join(prefix, "no-npmrc");
        const ownerPrefix = await probe("prefix", "--global", "--globalconfig", noConfig);
        globalConfig = path.join(ownerPrefix, "etc", "npmrc");
      }
      const spec = path.resolve(archivePath);
      await run(
        [
          ...params.npm,
          "install",
          "--global",
          "--prefix",
          prefix,
          "--globalconfig",
          globalConfig,
          "--no-dry-run",
          "--no-package-lock-only",
          "--omit=dev",
          "--no-fund",
          "--no-audit",
          "--ignore-scripts=false",
          ...npmInstallScriptsAllowArgs(spec, prefix, policy),
          spec,
        ],
        prefix,
      );
      const { globalRoot } = resolveNpmGlobalPrefixLayoutFromPrefix(prefix);
      await renameStagedNpmPackageRoot(
        path.join(globalRoot, "openclaw"),
        releaseRoot,
        process.platform,
        deadline,
      );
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
