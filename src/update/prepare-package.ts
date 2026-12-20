import fs from "node:fs/promises";
import path from "node:path";
import { satisfies } from "semver";
import { withNodeRuntimePath } from "../../node-runtime-env.mjs";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { extractArchive, inspectTarArchive, readArchiveEntry } from "../infra/archive.js";
import { sha256File } from "../infra/directory-durability.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveNodeRuntimeExecutableAsync } from "../infra/node-runtime-executable.js";
import { applyNpmFreshnessBypassEnv } from "../infra/npm-install-env.js";
import { renameStagedNpmPackageRoot } from "../infra/package-update-filesystem.js";
import { retryAsync } from "../infra/retry.js";
import { readPackageManagerProbeValue } from "../infra/update-npm-prefix.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { checkNodeEngine, runsOnBun } from "./preflight.js";
import type { PrepareResult } from "./prepare-git.js";

type PackageManifest = {
  name?: string;
  version?: string;
  engines?: { node?: string };
  devDependencies?: unknown;
  workspaces?: unknown;
  scripts?: Record<string, string>;
};

export type StagedManifest = { digest: string; manifest: PackageManifest };

export async function readPackageArchive(archivePath: string, stage = false) {
  const digest = stage ? (await sha256File(archivePath)).digest : undefined;
  const entry = await readArchiveEntry(archivePath, "package/package.json", { maxBytes: 1 << 20 });
  const manifest: PackageManifest = JSON.parse(entry.toString("utf8"));
  return { archivePath, manifest, staged: digest ? { digest, manifest } : undefined };
}

export async function preparePackage(params: {
  spec: string;
  archivePath?: string;
  staged?: StagedManifest;
  staging: string;
  npm: string[];
  node: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  inheritIgnoreScripts?: boolean;
  onStep?: (name: string, status: "in_progress" | "completed") => void | Promise<void>;
}): Promise<PrepareResult> {
  const releaseRoot = path.join(params.staging, "openclaw");
  const deadline = Date.now() + params.timeoutMs;
  const bun = runsOnBun(params.node);
  const env: NodeJS.ProcessEnv = withNodeRuntimePath(params.env ?? process.env, params.node);
  delete env.OPENCLAW_UPDATE_IN_PROGRESS;
  applyNpmFreshnessBypassEnv(env, new Date(), { npmConfigCwd: params.staging });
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
  const npmArgs = ["--no-dry-run", "--pack-destination=.", "--heading=npm"];
  const runNpm = (args: string[], cwd: string, commandEnv = env) =>
    retryAsync(() => run([...params.npm, ...args, ...npmArgs], cwd, commandEnv), {
      attempts: 2,
      minDelayMs: 0,
      shouldRetry: (err) => {
        const output = stripAnsi(String(err));
        const [, code, syscall] =
          /\bnpm (?:ERR!|error) code (\S+)(?:\s+npm \S+ syscall (\S+))?/u.exec(output) ?? [];
        return /^(?:ECONNRESET|EIDLETIMEOUT|ETIMEDOUT read)\b/u.test(`${code} ${syscall}`);
      },
      onRetry: () =>
        fs.rm(path.join(cwd, "node_modules"), { recursive: true, force: true, maxRetries: 10 }),
    });
  let reason = "package-install-failed";
  try {
    await params.onStep?.("pack", "in_progress");
    let archivePath = params.archivePath;
    if (!archivePath) {
      await runNpm(["pack", params.spec, "--ignore-scripts", "--quiet"], params.staging);
      const [archive, extra] = (await fs.readdir(params.staging, { withFileTypes: true })).filter(
        (entry) => entry.isFile() && entry.name.endsWith(".tgz"),
      );
      if (!archive || extra) {
        throw new Error("npm pack did not produce one package archive.");
      }
      archivePath = path.join(params.staging, archive.name);
    }
    const manifestPath = path.join(releaseRoot, "package.json");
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
    } else {
      await inspectTarArchive(archive);
    }
    const { staged } = params;
    if (staged && (await sha256File(archivePath)).digest !== staged.digest) {
      throw new Error("The staged package archive changed after target selection.");
    }
    const manifest = staged
      ? structuredClone(staged.manifest)
      : (await readPackageArchive(archivePath)).manifest;
    await params.onStep?.("pack", "completed");
    if (manifest.name !== "openclaw") {
      throw new Error("Prepared archive is not the openclaw package.");
    }
    const version = typeof manifest.version === "string" ? manifest.version.trim() : "";
    if (!version) {
      throw new Error("Prepared package has no package version.");
    }
    const mismatch =
      !bun && manifest.engines?.node
        ? await checkNodeEngine(params.node, manifest.engines.node, { baseEnv: env }, remaining())
        : undefined;
    if (mismatch) {
      reason = "node-engine-mismatch";
      throw new Error(mismatch);
    }
    await params.onStep?.("install", "in_progress");
    if (bun) {
      const published = JSON.stringify(manifest);
      delete manifest.devDependencies;
      delete manifest.workspaces;
      for (const name of ["prepublish", "preprepare", "prepare", "postprepare"]) {
        delete manifest.scripts?.[name];
      }
      if (JSON.stringify(manifest) !== published) {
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
      if (process.platform === "win32") {
        const npmVersion = readPackageManagerProbeValue(
          await run([...params.npm, "--version"], prefix),
        );
        if (satisfies(npmVersion, "12.0.0 - 12.0.2")) {
          throw new Error(
            `npm ${npmVersion} on Windows silently skips install scripts for local archives. Upgrade npm to 12.1.0 or later and retry.`,
          );
        }
      }
      const spec = `file:${path.resolve(archivePath)}`;
      const dependencies = { openclaw: spec };
      const project = { private: true, dependencies, allowScripts: { [spec]: true } };
      const release = { ...manifest, resolved: spec };
      const packages = { "": { dependencies }, "node_modules/openclaw": release };
      await fs.writeFile(path.join(prefix, "package.json"), JSON.stringify(project));
      const lock = { lockfileVersion: 3, packages };
      await fs.writeFile(path.join(prefix, "package-lock.json"), JSON.stringify(lock));
      await runNpm(
        [
          "install",
          "--global=false",
          "--location=project",
          "--workspaces=false",
          "--install-strategy=shallow",
          "--package-lock",
          "--no-package-lock-only",
          "--omit=dev",
          "--no-fund",
          "--no-audit",
          ...(params.inheritIgnoreScripts ? [] : ["--ignore-scripts=false"]),
        ],
        prefix,
        Object.fromEntries(
          Object.entries(env).filter(([key]) => !/^npm_config_allow[-_]scripts$/iu.test(key)),
        ),
      );
      await renameStagedNpmPackageRoot(
        path.join(prefix, "node_modules", "openclaw"),
        releaseRoot,
        process.platform,
        deadline,
      );
      await fs.rm(prefix, { recursive: true });
    }
    await fs.rm(archivePath);
    await params.onStep?.("install", "completed");
    return { ok: true, releaseRoot, version };
  } catch (error) {
    return { ok: false, reason, stderrTail: formatErrorMessage(error).slice(-8192) };
  }
}
