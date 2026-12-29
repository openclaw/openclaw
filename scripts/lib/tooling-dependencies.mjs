import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import module, { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertDependencyInstallSpace,
  findPublishedTooling,
} from "../pr-lib/materialize-dependencies.mjs";
import { resolveConfiguredModulesDir } from "./local-check-runtime.mts";

function resolveTimeoutMs(key, fallbackMs) {
  if (!process.env.OPENCLAW_TIMEOUTS) {
    return fallbackMs;
  }
  try {
    const values = JSON.parse(process.env.OPENCLAW_TIMEOUTS);
    const value =
      values && typeof values === "object" && !Array.isArray(values) && Object.hasOwn(values, key)
        ? values[key]
        : undefined;
    return Number.isSafeInteger(value) && value > 0 && value <= 2_147_000_000 ? value : fallbackMs;
  } catch {
    return fallbackMs;
  }
}

const sharedPrefix = "shared-pr-tooling-";
// Present only in installs this resolver published; its mtime records the last use.
const sharedMarker = ".openclaw-shared-tooling";

function isWithin(root, target) {
  const rel = relative(root, target);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !isAbsolute(rel)
  );
}

function contained(root, target) {
  const physical = realpathSync(target);
  if (!isWithin(root, physical)) {
    throw new Error("Tooling package escapes its installed dependency owner.");
  }
  return physical;
}

function packageName(specifier) {
  return specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
}

function declaredVersion(manifest, name) {
  return (
    manifest.dependencies?.[name] ??
    manifest.devDependencies?.[name] ??
    manifest.optionalDependencies?.[name]
  );
}

function readManifest(checkout) {
  return JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
}

function qualifiedPackage(manifest, root, specifier, consumer, owner = root) {
  const name = packageName(specifier);
  const required = declaredVersion(manifest, name);
  const modules = realpathSync(join(root, "node_modules"));
  const directory = contained(modules, join(owner, "node_modules", name));
  const installed = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  if (!required || installed.name !== name || installed.version !== required) {
    throw new Error(
      `Installed ${consumer} dependency '${name}' has version ${installed.version}; this checkout requires ${required ?? "undeclared"}. Tooling root: ${root}. Refresh that tooling root with pnpm install --frozen-lockfile in a clean main checkout or install dependencies locally.`,
    );
  }
  return directory;
}

function repository(url, root) {
  if (/^(?:\.?\.?\/|\/)/.test(url)) {
    return realpathSync(resolve(root, url));
  }
  const parsed = new URL(url.replace(/^git@([^:]+):/, "ssh://git@$1/"));
  if (parsed.protocol === "file:") {
    return realpathSync(decodeURIComponent(parsed.pathname));
  }
  return `${parsed.hostname.toLowerCase()}/${parsed.pathname
    .replace(/^\/|\/$/g, "")
    .replace(/\.git$/, "")
    .toLowerCase()}`;
}

export function toolingDependencyOptions(checkout, consumer, { tsx = false } = {}) {
  if (
    statSync(join(checkout, "node_modules"), { throwIfNoEntry: false })?.isDirectory() ||
    resolveConfiguredModulesDir(checkout)
  ) {
    return {};
  }
  let root = checkout;
  try {
    const gitEnv = { ...process.env };
    for (const key of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_COMMON_DIR",
      "GIT_INDEX_FILE",
      "GIT_PREFIX",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ]) {
      delete gitEnv[key];
    }
    const git = (cwd, args, timeout = resolveTimeoutMs("tooling.git-inspect", 10_000)) =>
      spawnSync(process.env.OPENCLAW_PR_GIT || "git", ["-C", cwd, ...args], {
        env: gitEnv,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout,
        stdio: ["ignore", "pipe", "pipe"],
      });
    const common = git(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (common.status !== 0) {
      throw new Error("Cannot find the canonical checkout.");
    }
    const canonical = realpathSync(dirname(common.stdout.trim()));
    const commonDir = realpathSync(common.stdout.trim());
    let requested = process.env.OPENCLAW_PR_TOOLING_ROOT;
    if (!requested) {
      const config = git(canonical, ["config", "--path", "--get", "openclaw.pr.toolingRoot"]);
      if (config.status !== 0 && config.status !== 1) {
        throw new Error("Cannot read openclaw.pr.toolingRoot.");
      }
      requested = config.stdout.trim();
    }
    root = resolve(canonical, requested || ".");
    root = realpathSync(root);
    // A donor supplies executable packages, so it must be a full checkout of this repository.
    const qualify = (donor) => {
      const inside = git(donor, ["rev-parse", "--is-inside-work-tree"]);
      const top = git(donor, ["rev-parse", "--show-toplevel"]);
      if (
        inside.status !== 0 ||
        inside.stdout.trim() !== "true" ||
        top.status !== 0 ||
        realpathSync(top.stdout.trim()) !== donor
      ) {
        throw new Error("Not a repository top level.");
      }
      const sparse = git(donor, ["config", "--bool", "--get", "core.sparseCheckout"]);
      if (sparse.status !== 0 && sparse.status !== 1) {
        throw new Error("Cannot read core.sparseCheckout.");
      }
      if (sparse.stdout.trim() === "true") {
        throw new Error("Sparse checkout.");
      }
      const donorCommon = git(donor, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
      if (donorCommon.status !== 0) {
        throw new Error("Cannot identify repository database.");
      }
      if (realpathSync(donorCommon.stdout.trim()) === commonDir) {
        return;
      }
      const origin = git(donor, ["remote", "get-url", "origin"]);
      const checkoutOrigin = git(checkout, ["remote", "get-url", "origin"]);
      if (origin.status !== 0 || checkoutOrigin.status !== 0) {
        throw new Error("Cannot identify origin repository.");
      }
      if (
        repository(origin.stdout.trim(), donor) !==
        repository(checkoutOrigin.stdout.trim(), checkout)
      ) {
        throw new Error("Different repository.");
      }
    };
    if (requested) {
      qualify(root);
    }
    const lockPath = join(checkout, "pnpm-lock.yaml");
    if (
      process.platform !== "win32" &&
      (requested ||
        statSync(join(root, "node_modules"), { throwIfNoEntry: false })?.isDirectory()) &&
      statSync(lockPath, { throwIfNoEntry: false })
    ) {
      const { pnpmLockfileDocuments } = createRequire(import.meta.url)(
        "./pnpm-lockfile-documents.mjs",
      );
      const lock = readFileSync(lockPath, "utf8");
      const dependencies = pnpmLockfileDocuments(lock).dependencies;
      const matches = (directory) => {
        const installed = join(directory, "node_modules/.pnpm/lock.yaml");
        try {
          return (
            statSync(installed, { throwIfNoEntry: false })?.isFile() &&
            pnpmLockfileDocuments(readFileSync(installed, "utf8")).dependencies === dependencies
          );
        } catch {
          return false;
        }
      };
      if (!matches(root)) {
        const base = git(checkout, ["merge-base", "HEAD", "refs/remotes/origin/main"]);
        const revision = base.stdout.trim();
        const sourceLock = git(canonical, ["show", `${revision}:pnpm-lock.yaml`]);
        if (base.status !== 0 || sourceLock.status !== 0 || sourceLock.stdout !== lock) {
          throw new Error("Changed lockfile requires an independently installed checkout.");
        }
        // One shared install per dependency set: checkouts on different main bases reuse
        // each other's install instead of creating a new full install on every switch.
        const parent = dirname(canonical);
        const keyed = join(
          parent,
          // Keyed by checkout too, so another clone in the same parent never adopts this one's install.
          `${sharedPrefix}${createHash("sha256").update(`${canonical}\0${dependencies}`).digest("hex").slice(0, 16)}`,
        );
        const slot = (n) => (n === 0 ? keyed : `${keyed}-${n}`);
        const findPublished = (direct) =>
          findPublishedTooling({ canonical, commonDir, git, key: keyed, matches, direct });
        const findPublishedOrCheckSpace = (directory) => {
          const ready = findPublished();
          if (ready) {
            return ready;
          }
          try {
            assertDependencyInstallSpace(directory);
          } catch (error) {
            const peer = error.code === "ERR_DEPENDENCY_INSTALL_SPACE" && findPublished();
            if (!peer) {
              throw error;
            }
            return peer;
          }
          return undefined;
        };
        const prepareShared = () => {
          // Install beside the published path so a concurrent launch never sees a partial tree.
          const staging = mkdtempSync(join(parent, `${sharedPrefix}staging-`));
          const remove = (directory) => {
            const removed = git(
              canonical,
              ["worktree", "remove", "--force", directory],
              resolveTimeoutMs("tooling.worktree-remove", 600_000),
            );
            if (removed.status !== 0) {
              console.error(
                `[${consumer}] tooling cleanup failed at ${directory}: ${removed.stderr || removed.error?.message || removed.signal || `git exited ${removed.status}`}`,
              );
            }
          };
          const created = git(
            canonical,
            ["worktree", "add", "--detach", staging, revision],
            resolveTimeoutMs("tooling.worktree-create", 120_000),
          );
          if (created.status !== 0) {
            remove(staging);
            throw new Error(`Cannot prepare shared tooling at ${staging}: ${created.stderr}`);
          }
          try {
            qualify(staging);
            const peer = findPublishedOrCheckSpace(staging);
            if (peer) {
              remove(staging);
              return peer;
            }
          } catch (error) {
            remove(staging);
            throw error;
          }
          console.error(`[${consumer}] installing matching shared tooling at ${keyed}`);
          const installEnv = {
            ...gitEnv,
            NPM_CONFIG_WORKSPACE_DIR: staging,
            npm_config_workspace_dir: staging,
            PNPM_CONFIG_LOCKFILE_DIR: staging,
            pnpm_config_lockfile_dir: staging,
          };
          const installed = spawnSync(
            "pnpm",
            [
              "install",
              "--frozen-lockfile",
              "--prefer-offline",
              "--config.modules-dir=node_modules",
              "--config.virtual-store-dir=node_modules/.pnpm",
              `--config.lockfile-dir=${staging}`,
            ],
            {
              cwd: staging,
              env: installEnv,
              stdio: ["ignore", 2, 2],
              timeout: resolveTimeoutMs("tooling.dependencies-install", 600_000),
            },
          );
          if (installed.status !== 0 || !matches(staging)) {
            remove(staging);
            throw new Error("Shared tooling installation failed.");
          }
          // This qualifies pnpm's selected execution runtime, not earlier install hooks.
          // Keep launcher diagnostics on stderr; only exact stdout qualifies the receipt.
          let receipt = "";
          if (!process.versions.bun) {
            try {
              const probe = spawnSync(
                "pnpm",
                [
                  "exec",
                  process.execPath,
                  "--input-type=module",
                  "-e",
                  `
import { accessSync, constants, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
const selected = (process.env.PATH ?? "").split(delimiter).map(path => join(path, "node")).find(path => {
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
});
if (!selected || realpathSync(selected) !== realpathSync(process.execPath)) process.exit(1);
console.log(JSON.stringify({ platform: process.platform, arch: process.arch, modules: process.versions.modules, node: process.version }));
`,
                ],
                {
                  cwd: staging,
                  env: installEnv,
                  encoding: "utf8",
                  timeout: 10_000,
                  killSignal: "SIGKILL",
                  maxBuffer: 4096,
                  stdio: ["ignore", "pipe", 2],
                },
              );
              const runtime = {
                platform: process.platform,
                arch: process.arch,
                modules: process.versions.modules,
                node: process.version,
              };
              const installedLock = readFileSync(
                join(staging, "node_modules/.pnpm/lock.yaml"),
                "utf8",
              );
              if (
                probe.status === 0 &&
                !probe.error &&
                !probe.signal &&
                probe.stdout.trim() === JSON.stringify(runtime) &&
                installedLock === dependencies &&
                !lock.startsWith("\uFEFF") &&
                !lock.includes("\r") &&
                readFileSync(join(staging, "pnpm-lock.yaml"), "utf8") === lock
              ) {
                receipt = JSON.stringify({
                  version: 1,
                  key: basename(keyed),
                  runtime,
                  sourceLock: createHash("sha256").update(lock).digest("hex"),
                  installedLock: createHash("sha256").update(installedLock).digest("hex"),
                });
              }
            } catch {
              receipt = "";
            }
          }
          writeFileSync(join(staging, sharedMarker), receipt, { flag: "wx", mode: 0o600 });
          for (let n = 0; ; n++) {
            const target = slot(n);
            // rename() refuses an occupied destination, unlike `git worktree move`, which nests.
            try {
              renameSync(staging, target);
            } catch (error) {
              if (!statSync(target, { throwIfNoEntry: false })) {
                remove(staging);
                throw error;
              }
              const peer = findPublished(target);
              if (peer) {
                // A concurrent launch published this dependency set first; use theirs.
                remove(staging);
                return peer;
              }
              console.error(
                `[${consumer}] shared tooling at ${target} is stale; leaving it in place`,
              );
              continue;
            }
            const repaired = git(
              canonical,
              ["worktree", "repair", target],
              resolveTimeoutMs("tooling.worktree-repair", 60_000),
            );
            if (repaired.status !== 0) {
              throw new Error(`Cannot register shared tooling at ${target}: ${repaired.stderr}`);
            }
            return target;
          }
        };
        root = findPublishedOrCheckSpace(parent) ?? prepareShared();
        if (requested && !process.env.OPENCLAW_PR_TOOLING_ROOT) {
          const selected = git(canonical, ["config", "openclaw.pr.toolingRoot", root]);
          if (selected.status !== 0) {
            console.error(
              `Warning: matching tooling is ready, but its selection was not saved: ${selected.stderr}`,
            );
          }
        }
      }
    }
    if (!statSync(join(root, "node_modules"), { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error("Missing node_modules.");
    }
    if (statSync(join(root, sharedMarker), { throwIfNoEntry: false })) {
      // Records last use so operators can retire unused installs (see pr-tooling docs).
      const now = new Date();
      utimesSync(join(root, sharedMarker), now, now);
    }
  } catch (error) {
    if (error.code === "ERR_DEPENDENCY_INSTALL_SPACE") {
      throw error;
    }
    throw new Error(
      `Cannot resolve tooling dependencies at ${root}. ${error.message} Install dependencies in this checkout or set OPENCLAW_PR_TOOLING_ROOT to an installed checkout of this repository.`,
      { cause: error },
    );
  }
  const hook = new URL(import.meta.url);
  hook.searchParams.set("root", root);
  hook.searchParams.set("checkout", checkout);
  hook.searchParams.set("consumer", consumer);
  let tsxImport;
  if (tsx) {
    const directory = qualifiedPackage(readManifest(checkout), root, "tsx/esm", consumer);
    const require = createRequire(join(directory, "package.json"));
    tsxImport = pathToFileURL(contained(directory, require.resolve("tsx/esm"))).href;
  }
  console.error(`[${consumer}] resolving missing packages from scripts/pr tooling root ${root}`);
  return { execArgv: ["--import", hook.href], ...(tsxImport ? { tsxImport } : {}) };
}

const params = new URL(import.meta.url).searchParams;
const root = params.get("root");
if (root) {
  const checkout = realpathSync(params.get("checkout"));
  const consumer = params.get("consumer");
  const manifests = new Map([[checkout, readManifest(checkout)]]);
  const sourceOwner = (context) => {
    const importer = context.parentURL?.startsWith("file:")
      ? fileURLToPath(context.parentURL)
      : undefined;
    if (
      !importer ||
      !isWithin(checkout, importer) ||
      relative(checkout, importer).split(sep).includes("node_modules")
    ) {
      return undefined;
    }
    let directory = dirname(contained(checkout, importer));
    while (!manifests.has(directory)) {
      if (statSync(join(directory, "package.json"), { throwIfNoEntry: false })?.isFile()) {
        manifests.set(directory, readManifest(directory));
        break;
      }
      directory = dirname(directory);
    }
    return { directory, manifest: manifests.get(directory) };
  };
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (isAbsolute(specifier) || /^(?:\.{1,2}(?:\/|$)|[a-z][a-z\d+.-]*:|#)/i.test(specifier)) {
        return nextResolve(specifier, context);
      }
      const owner = sourceOwner(context);
      if (!owner) {
        return nextResolve(specifier, context);
      }
      let resolved;
      try {
        resolved = nextResolve(specifier, context);
      } catch (error) {
        if (
          error?.code !== "ERR_MODULE_NOT_FOUND" &&
          !declaredVersion(owner.manifest, packageName(specifier))
        ) {
          throw error;
        }
      }
      if (resolved) {
        const target = resolved.url.startsWith("file:") ? fileURLToPath(resolved.url) : undefined;
        if (!target || isWithin(checkout, realpathSync(target))) {
          return resolved;
        }
        if (!target.split(sep).includes("node_modules")) {
          throw new Error("Tooling package escapes its installed dependency owner.");
        }
      }
      const donor =
        owner.directory === checkout
          ? root
          : contained(root, join(root, relative(checkout, owner.directory)));
      const directory = qualifiedPackage(owner.manifest, root, specifier, consumer, donor);
      const donorParent = join(donor, "package.json");
      const request = context.conditions.includes("require")
        ? createRequire(donorParent).resolve(specifier)
        : specifier;
      resolved = nextResolve(request, {
        ...context,
        parentURL: pathToFileURL(donorParent).href,
      });
      contained(directory, fileURLToPath(resolved.url));
      return resolved;
    },
  });
}
