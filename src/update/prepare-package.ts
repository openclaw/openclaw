import fs from "node:fs/promises";
import path from "node:path";
import { satisfies } from "semver";
import { withNodeRuntimePath } from "../../node-runtime-env.mjs";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { extractArchive, inspectTarArchive, readArchiveEntry } from "../infra/archive.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveNodeRuntimeExecutableAsync } from "../infra/node-runtime-executable.js";
import { applyNpmFreshnessBypassEnv } from "../infra/npm-install-env.js";
import { renameStagedNpmPackageRoot } from "../infra/package-update-filesystem.js";
import { retryAsync } from "../infra/retry.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { readPackageManagerProbeValue } from "../infra/update-npm-prefix.js";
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
  inheritIgnoreScripts?: boolean;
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
  const runNpm = (args: string[], cwd: string, commandEnv = env) =>
    retryAsync(() => run([...params.npm, ...args, "--heading=npm"], cwd, commandEnv), {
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
      await fs.writeFile(
        path.join(prefix, "package.json"),
        JSON.stringify({ private: true, dependencies, allowScripts: { [spec]: true } }),
      );
      await fs.writeFile(
        path.join(prefix, "package-lock.json"),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            "": { dependencies },
            "node_modules/openclaw": { ...manifest, resolved: spec },
          },
        }),
      );
      await runNpm(
        [
          "install",
          "--global=false",
          "--location=project",
          "--workspaces=false",
          "--install-strategy=shallow",
          "--package-lock",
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
      await fs.rm(archivePath);
    }
    await params.onStep?.("install", "completed");
    const buildId = await readBuiltGatewayBuildId(releaseRoot);
    return { ok: true, releaseRoot, version, ...(buildId ? { buildId } : {}) };
  } catch (error) {
    return { ok: false, reason, stderrTail: formatErrorMessage(error).slice(-8192) };
  }
}
