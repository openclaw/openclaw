import fs from "node:fs/promises";
import path from "node:path";
import { satisfies } from "semver";
import { withNodeRuntimePath } from "../../node-runtime-env.mjs";
import { stripAnsi } from "../../packages/terminal-core/src/ansi.js";
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { extractArchive, inspectTarArchive, readArchiveEntry } from "../infra/archive.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveNodeRuntimeExecutableAsync } from "../infra/node-runtime-executable.js";
import { renameStagedNpmPackageRoot } from "../infra/package-update-filesystem.js";
import { readBuiltGatewayBuildId } from "../infra/update-git-runtime.js";
import { readPackageManagerProbeValue } from "../infra/update-npm-prefix.js";
import { runCommandWithTimeout } from "../process/exec.js";
import type { PrepareResult } from "./prepare-git.js";

const PROJECT_ONLY_INSTALL_SCRIPTS = [
  "prepublish",
  "preprepare",
  "prepare",
  "postprepare",
] as const;

function isNpmPackIdleTimeout(stderr: string): boolean {
  return stripAnsi(stderr)
    .split(/\r?\n/u)
    .some((line) => {
      const match = /^(?:(.*?)\s)?(?:error|ERR!) code ([A-Z0-9_]+)\s*$/u.exec(line);
      if (!match) {
        return false;
      }
      // Message lines can quote arbitrary registry text (including "error code ...").
      // Reject any prefix that already contains a diagnostic level so only npm's
      // explicit code field is considered.
      if (/(?:^|\s)(?:error|ERR!)(?=\s|$)/u.test(match[1] ?? "")) {
        return false;
      }
      return match[2] === "EIDLETIMEOUT";
    });
}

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
      if (argv[params.npm.length] === "pack" && isNpmPackIdleTimeout(result.stderr)) {
        reason = "package-download-timeout";
      }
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
        [...params.npm, "pack", params.spec, "--ignore-scripts", "--quiet"],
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
      for (const name of PROJECT_ONLY_INSTALL_SCRIPTS) {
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
      await run(
        [
          ...params.npm,
          "install",
          "--global=false",
          "--location=project",
          "--workspaces=false",
          "--install-strategy=shallow",
          "--package-lock",
          "--omit=dev",
          "--no-fund",
          "--no-audit",
          "--ignore-scripts=false",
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
    return {
      ok: false,
      reason,
      stderrTail: formatErrorMessage(error).slice(-8192),
    };
  }
}
