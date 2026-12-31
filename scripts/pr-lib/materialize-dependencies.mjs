import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
  statfsSync,
  symlinkSync,
  writeSync,
} from "node:fs";
import { createRequire, Module } from "node:module";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const publishedToolingOption = "--published-tooling";

export function findPublishedTooling({
  canonical,
  commonDir = join(canonical, ".git"),
  git,
  key,
  matches,
  sourceLock,
  workspaces = [],
  direct,
  deadline = process.hrtime.bigint() + 30_000_000_000n,
}) {
  const automatic = sourceLock !== undefined;
  const withinBudget = () => !automatic || process.hrtime.bigint() < deadline;
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  // The authenticated bootstrap cannot import the producer's YAML parser. Admit only
  // canonical one/two-document bytes, then key discovery before reading any donor.
  const frozen = automatic ? sourceLock.toString() : "";
  const documents = frozen.split("\n---\n");
  const dependencies = documents.at(-1);
  if (
    automatic &&
    (!dependencies ||
      dependencies.startsWith("---\n") ||
      frozen.startsWith("\uFEFF") ||
      frozen.includes("\r") ||
      (documents.length !== 1 &&
        !(documents.length === 2 && documents[0].startsWith("---\n") && documents[0].length > 4)))
  ) {
    return undefined;
  }
  const installedBytes = Buffer.from(dependencies);
  const expectedKey = automatic
    ? "shared-pr-tooling-" + hash(`${canonical}\0${dependencies}`).slice(0, 16)
    : undefined;
  const sourceDigest = automatic ? hash(sourceLock) : undefined;
  const installedDigest = automatic ? hash(installedBytes) : undefined;
  function* candidates() {
    // A producer's rename precedes Git registration repair. Only it may inspect that
    // direct slot; automatic reuse requires the registered roster and reciprocal links.
    if (!automatic && (direct || key)) {
      yield direct || key;
    }
    let registered;
    try {
      if (!withinBudget()) {
        return;
      }
      registered = git(canonical, ["worktree", "list", "--porcelain", "-z"]);
    } catch (error) {
      if (!automatic) {
        throw error;
      }
      return;
    }
    if (
      registered.status !== 0 ||
      (automatic && (registered.error || registered.signal || registered.stderr))
    ) {
      if (!automatic) {
        throw new Error("Cannot list shared tooling worktrees.");
      }
      return;
    }
    for (const field of registered.stdout.split("\0")) {
      if (!withinBudget()) {
        return;
      }
      if (field.startsWith("worktree ")) {
        yield field.slice(9);
      }
    }
  }
  const physical = (path, directory = true) => {
    if (!withinBudget()) {
      throw new Error("Published tooling discovery budget exhausted");
    }
    const stat = lstatSync(path);
    return (
      (directory ? stat.isDirectory() : stat.isFile()) &&
      stat.uid === process.getuid() &&
      (stat.mode & 0o022) === 0 &&
      realpathSync(path) === path
    );
  };
  const read = (directory, args) => {
    if (!withinBudget()) {
      throw new Error("Published tooling discovery budget exhausted");
    }
    const result = git(directory, args);
    if (result.status !== 0 || (automatic && (result.error || result.signal || result.stderr))) {
      throw new Error("Unqualified tooling Git read");
    }
    return result.stdout.trim();
  };
  for (const candidate of candidates()) {
    if (!withinBudget()) {
      return undefined;
    }
    const name = basename(candidate);
    if (
      dirname(candidate) !== dirname(canonical) ||
      !/^shared-pr-tooling-[a-f0-9]{16}(?:-[1-9]\d*)?$/.test(name) ||
      (automatic && name !== expectedKey && !name.startsWith(expectedKey + "-")) ||
      (key && candidate !== key && !new RegExp(`^${basename(key)}-[1-9]\\d*$`).test(name))
    ) {
      continue;
    }
    try {
      const marker = join(candidate, ".openclaw-shared-tooling");
      if (!automatic) {
        if (realpathSync(candidate) !== candidate || !statSync(marker, { throwIfNoEntry: false })) {
          continue;
        }
      } else if (
        !physical(candidate) ||
        !physical(marker, false) ||
        lstatSync(marker).size > 4096 ||
        lstatSync(marker).nlink !== 1
      ) {
        continue;
      }
      if (!automatic && matches && !matches(candidate)) {
        continue;
      }
      if (automatic) {
        const receipt = JSON.parse(readFileSync(marker, "utf8"));
        const lock = join(candidate, "node_modules/.pnpm/lock.yaml");
        const source = join(candidate, "pnpm-lock.yaml");
        if (!physical(lock, false) || !physical(source, false)) {
          continue;
        }
        if (!readFileSync(lock).equals(installedBytes)) {
          continue;
        }
        const store = join(candidate, "node_modules/.pnpm");
        if (!physical(store)) {
          continue;
        }
        if (
          receipt.version !== 1 ||
          receipt.key !== expectedKey ||
          receipt.sourceLock !== sourceDigest ||
          receipt.sourceLock !== hash(readFileSync(source)) ||
          receipt.installedLock !== installedDigest ||
          !isDeepStrictEqual(receipt.runtime, {
            platform: process.platform,
            arch: process.arch,
            modules: process.versions.modules,
            node: process.version,
          })
        ) {
          continue;
        }
        for (const modules of [
          join(candidate, "node_modules"),
          join(candidate, "packages/markdown-core/node_modules"),
        ]) {
          if (
            !lstatSync(modules, { throwIfNoEntry: false }) &&
            modules !== join(candidate, "node_modules")
          ) {
            continue;
          }
          if (!physical(modules)) {
            throw new Error("Unqualified tooling modules");
          }
          const ownedAlias = (path, aliasName) => {
            if (!withinBudget()) {
              throw new Error("Published tooling discovery budget exhausted");
            }
            const target = realpathSync(path);
            if (statSync(target).uid !== process.getuid()) {
              return false;
            }
            if (target.startsWith(store + sep)) {
              return true;
            }
            if (
              !workspaces.includes(aliasName) ||
              !(target === candidate || dirname(target) === join(candidate, "packages"))
            ) {
              return false;
            }
            const manifest = join(target, "package.json");
            return (
              physical(manifest, false) &&
              JSON.parse(readFileSync(manifest, "utf8")).name === aliasName
            );
          };
          for (const entry of readdirSync(modules)) {
            const path = join(modules, entry);
            if (entry.startsWith(".")) {
              if (!realpathSync(path).startsWith(candidate + sep)) {
                throw new Error("Escaped tooling metadata");
              }
            } else if (entry.startsWith("@")) {
              if (!physical(path)) {
                throw new Error("Unqualified tooling scope");
              }
              for (const child of readdirSync(path)) {
                if (!ownedAlias(join(path, child), `${entry}/${child}`)) {
                  throw new Error("Escaped scoped tooling alias");
                }
              }
            } else if (!ownedAlias(path, entry)) {
              throw new Error("Escaped tooling alias");
            }
          }
        }
      }
      if (
        read(candidate, ["rev-parse", "--is-inside-work-tree"]) !== "true" ||
        realpathSync(read(candidate, ["rev-parse", "--show-toplevel"])) !== candidate ||
        realpathSync(
          read(candidate, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
        ) !== (automatic ? join(canonical, ".git") : commonDir)
      ) {
        continue;
      }
      if (automatic) {
        const admin = read(candidate, ["rev-parse", "--absolute-git-dir"]);
        const pointer = join(candidate, ".git");
        const back = join(admin, "gitdir");
        if (
          dirname(admin) !== join(canonical, ".git/worktrees") ||
          !physical(admin) ||
          !physical(pointer, false) ||
          !physical(back, false)
        ) {
          continue;
        }
        const link = readFileSync(pointer, "utf8").trim();
        if (
          !link.startsWith("gitdir: ") ||
          resolve(candidate, link.slice(8)) !== admin ||
          resolve(admin, readFileSync(back, "utf8").trim()) !== pointer
        ) {
          continue;
        }
      }
      const sparse = git(candidate, ["config", "--bool", "--get", "core.sparseCheckout"]);
      if ((sparse.status !== 0 && sparse.status !== 1) || sparse.stdout.trim() === "true") {
        continue;
      }
      if (
        automatic &&
        (sparse.error ||
          sparse.signal ||
          sparse.stderr ||
          (sparse.status === 0 && sparse.stdout.trim() !== "false") ||
          read(candidate, [
            "--no-lazy-fetch",
            "ls-files",
            "--",
            ":(icase).openclaw-shared-tooling",
          ]) ||
          read(candidate, ["--no-lazy-fetch", "ls-tree", "-z", "HEAD"])
            .split("\0")
            .some((entry) => /\t\.openclaw-shared-tooling$/i.test(entry)))
      ) {
        continue;
      }
    } catch {
      continue;
    }
    if (!withinBudget()) {
      return undefined;
    }
    if (!automatic || !matches || matches(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function assertDependencyInstallSpace(directory) {
  const required = 8n * 1024n ** 3n;
  let available;
  try {
    const { bavail, bsize } = statfsSync(directory, { bigint: true });
    if (typeof bavail !== "bigint" || typeof bsize !== "bigint" || bavail < 0n || bsize <= 0n) {
      throw new Error("Invalid filesystem capacity");
    }
    available = bavail * bsize;
  } catch (cause) {
    throw Object.assign(
      new Error(
        `Cannot determine disk space for dependency installation at ${directory}. Check the volume before preparing dependencies.`,
        { cause },
      ),
      { code: "ERR_DEPENDENCY_INSTALL_SPACE" },
    );
  }
  if (available < required) {
    const availableGiB = (Number(available) / 1024 ** 3).toFixed(2);
    throw Object.assign(
      new Error(
        `Insufficient disk space for dependency installation at ${directory}: ${available} bytes available (${availableGiB} GiB), ${required} required (4 GiB setup plus 4 GiB reserve). Free space, run scripts/pr gc, or set OPENCLAW_PR_TOOLING_ROOT to a matching installed full checkout.`,
      ),
      { code: "ERR_DEPENDENCY_INSTALL_SPACE" },
    );
  }
}

function installManifest(readBlob, oid, field) {
  const limit = 1024 * 1024;
  const bytes = readBlob(oid, limit);
  if (
    bytes.length > limit ||
    createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== oid
  ) {
    return undefined;
  }
  const manifest = JSON.parse(bytes.toString("utf8"));
  if (!bytes.equals(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`))) {
    return undefined;
  }
  if (field === "testCommands") {
    for (const [name, command] of Object.entries(manifest.scripts)) {
      if (/^test(?::|$)/u.test(name)) {
        if (typeof command !== "string") {
          return undefined;
        }
        manifest.scripts[name] = "";
      }
    }
  } else if (field === "staticAssets") {
    const assets = manifest.openclaw.build.staticAssets;
    if (
      !Array.isArray(assets) ||
      !assets.every(
        (entry) =>
          typeof entry.source === "string" &&
          typeof entry.output === "string" &&
          Object.keys(entry).length === 2,
      )
    ) {
      return undefined;
    }
    manifest.openclaw.build.staticAssets = [];
  } else {
    return undefined;
  }
  return JSON.stringify(manifest);
}

function matchesInstallAudit(inputs, audit, readBlob) {
  const matches = (rows) =>
    createHash("sha256").update(rows.join("\0")).digest("hex") === audit.auditSha256;
  if (matches(inputs)) {
    return true;
  }
  if (!audit.manifestMetadata || !readBlob) {
    return false;
  }
  const changed = [];
  const original = inputs.map((row) => {
    const match = /^100644 blob ([a-f0-9]{40})\t((?:.*\/)?package\.json)$/u.exec(row);
    const pin = match && audit.manifestMetadata[match[2]];
    if (!pin || pin.blob === match[1] || !/^[a-f0-9]{40}$/u.test(pin.blob)) {
      return row;
    }
    changed.push([match[1], pin]);
    return `100644 blob ${pin.blob}\t${match[2]}`;
  });
  if (!changed.length || !matches(original)) {
    return false;
  }
  try {
    return changed.every(([oid, pin]) => {
      const before = installManifest(readBlob, pin.blob, pin.field);
      return before !== undefined && before === installManifest(readBlob, oid, pin.field);
    });
  } catch {
    return false;
  }
}

export function projectDependencyInputs(rows, audit, readBlob) {
  const names = rows.map((row) => row.slice(row.indexOf("\t") + 1));
  const directory = (path) => `${path.toLowerCase()}/`;
  const files = new Set();
  for (const path of audit.files) {
    const name = path.toLowerCase();
    files.add(name);
    if (name.endsWith(".ts")) {
      files.add(`${name.slice(0, -3)}.js`);
    }
  }
  const directories = audit.directories.map(directory);
  const isNativeInput = (relativePath) => {
    const firstEntry = /^.*?\.(?:ts|mts|mjs|js|json)(?=\/|$)/is.exec(relativePath);
    return firstEntry !== null && !/\.(?:test|spec)\./.test(firstEntry[0]);
  };
  const validators = (audit.validatorDirectories ?? []).map(directory);
  const codeInputs = [...files, ...directories, ...validators];
  const generated = (audit.generated ?? []).map(directory);
  for (const prefix of generated) {
    for (const slash of prefix.matchAll(/\//gu)) {
      files.add(prefix.slice(0, slash.index));
    }
  }
  const installPath =
    /(?:^|\/)(?:node_modules|binding\.gyp|package\.(?:json5?|yaml)|\.npmrc|\.pnpmfile\.[cm]js|pnpm-workspace\.yaml)(?:\/|$)/;
  let inputs = rows.filter((row, index) => {
    const path = names[index];
    const name = path.toLowerCase();
    return (
      files.has(name) ||
      name === "pnpm-lock.yaml" ||
      name.startsWith("patches/") ||
      installPath.test(name) ||
      (name.endsWith("/tsconfig.json") &&
        codeInputs.some((input) => input.startsWith(name.slice(0, -"tsconfig.json".length)))) ||
      generated.some((prefix) => name.startsWith(prefix)) ||
      directories.some(
        (prefix) => name.startsWith(prefix) && isNativeInput(path.slice(prefix.length)),
      ) ||
      (validators.some((prefix) => name.startsWith(prefix)) &&
        /\.[cm]?[jt]s$/.test(name) &&
        !/\.test\.[^./]+$/.test(path))
    );
  });
  let audited = false;
  if (audit.auditSha256 && !inputs.some((row) => row.startsWith("120000 "))) {
    const candidate = inputs.filter((row) => {
      const path = row.slice(row.indexOf("\t") + 1);
      if (path !== "patches/README.md" && path !== "patches/.gitkeep") {
        return true;
      }
      const name = path.toLowerCase();
      return (
        !row.startsWith("100644 blob ") ||
        files.has(name) ||
        inputs.some((other) => other !== row && other.toLowerCase().endsWith("\t" + name))
      );
    });
    if (matchesInstallAudit(candidate, audit, readBlob)) {
      inputs = candidate;
      audited = true;
    } else if (candidate.length !== inputs.length) {
      audited = matchesInstallAudit(inputs, audit, readBlob);
    }
  }
  const present = (path) => {
    const prefix = `${path}/`;
    return names.some((name) => name === path || name.startsWith(prefix));
  };
  return {
    inputs,
    audited,
    presence: audit.presence.map(present),
    hasDist: names.some((name) => /^dist(?:\/|$)/iu.test(name)),
  };
}

async function materializeDependencies() {
  const { assertDependencyTarget } = await import("./cache-lifetime.mjs");
  const automatic = process.argv[4] === publishedToolingOption;
  const { _findPath: resolveInLookup, _extensions: lookupExtensions } = Module;
  const started = performance.now();
  const deadline = automatic && process.argv[5] ? BigInt(process.argv[5]) : undefined;
  const withinBudget = () =>
    performance.now() - started <= 10_000 &&
    (deadline === undefined || process.hrtime.bigint() < deadline);
  const assertFresh = () => {
    if (automatic && !withinBudget()) {
      console.error("Published dependency check budget exhausted");
      process.exit(78);
    }
    if (automatic && lstatSync(process.argv[3], { throwIfNoEntry: false })) {
      throw new Error("Automatic dependency destination changed");
    }
  };
  assertFresh();
  const store = automatic ? resolve(process.argv[2], ".pnpm") : undefined;
  const candidate = dirname(resolve(process.argv[2]));
  const visited = new Set();
  let entries = 0;
  let hiddenChecked = false;
  let importers;
  const checkPublished = (target, inspect) => {
    inspect(() => {
      if (typeof resolveInLookup !== "function") {
        throw new Error("Scoped Node resolution is unavailable");
      }
    });
    const root = inspect(() => realpathSync.native(store));
    assertDependencyTarget(root, process.argv[3]);
    const storeStat = inspect(() => {
      const stat = lstatSync(root);
      if (root !== store || !stat.isDirectory()) {
        throw new Error("Published store is not physical");
      }
      return stat;
    });
    const bounded = (operation) =>
      inspect(() => {
        if (++entries > 100_000 || !withinBudget()) {
          throw new Error("Published dependency closure exceeds its bounds");
        }
        return operation();
      });
    const owned = (physical, stat, contained = physical.startsWith(store + sep)) =>
      inspect(() => {
        if (
          !contained ||
          stat.dev !== storeStat.dev ||
          stat.uid !== process.getuid() ||
          (stat.mode & 0o022) !== 0 ||
          (!stat.isDirectory() && !stat.isFile())
        ) {
          throw new Error("Published dependency escapes its owned store");
        }
        return { physical, stat };
      });
    const checked = (path, aliasName) => {
      const physical = inspect(() => realpathSync.native(path));
      if (physical !== path || !physical.startsWith(store + sep)) {
        assertDependencyTarget(physical, process.argv[3]);
      }
      const stat = inspect(() => lstatSync(physical));
      let contained = physical.startsWith(store + sep);
      if (!contained && aliasName) {
        if (!importers) {
          const lock = join(store, "lock.yaml");
          const file = checked(lock);
          importers = inspect(() => {
            if (file.physical !== lock || !file.stat.isFile() || file.stat.size > 16 * 1024 ** 2) {
              throw new Error("Unqualified published importer document");
            }
            const paths = new Set();
            let section = false;
            for (const line of readFileSync(lock, "utf8").split("\n")) {
              if (line === "importers:") {
                section = true;
              } else if (section && /^\S/.test(line)) {
                break;
              } else if (section) {
                const name = /^ {2}(\.|[\w-]+(?:\/[\w.-]+)*):(?: \{\})?$/.exec(line)?.[1];
                if (
                  name &&
                  !name.split("/").some((part) => part === ".." || (part === "." && name !== "."))
                ) {
                  paths.add(resolve(candidate, name));
                }
              }
            }
            return paths;
          });
        }
        if (importers.has(physical)) {
          const manifest = join(physical, "package.json");
          const resolved = inspect(() => realpathSync.native(manifest));
          if (resolved !== manifest) {
            assertDependencyTarget(resolved, process.argv[3]);
          }
          contained = inspect(() => {
            const file = lstatSync(resolved);
            return (
              stat.isDirectory() &&
              resolved === manifest &&
              file.isFile() &&
              file.uid === process.getuid() &&
              file.dev === storeStat.dev &&
              (file.mode & 0o022) === 0 &&
              file.size <= 1024 ** 2 &&
              JSON.parse(readFileSync(manifest, "utf8")).name === aliasName
            );
          });
        }
      }
      return owned(physical, stat, contained);
    };
    const readPackage = (directory) => {
      const manifest = join(directory, "package.json");
      const file = checked(manifest);
      return inspect(() => {
        if (!file.stat.isFile() || file.stat.size > 1024 ** 2) {
          throw new Error("Unqualified published package manifest");
        }
        return JSON.parse(readFileSync(manifest, "utf8"));
      });
    };
    const each = (directory, visit) => {
      inspect(() => {
        if (!withinBudget()) {
          throw new Error("Published dependency closure exceeds its bounds");
        }
      });
      const before = checked(directory);
      inspect(() => {
        if (before.physical !== directory || !before.stat.isDirectory()) {
          throw new Error("Published dependency directory is not physical");
        }
      });
      const handle = inspect(() => opendirSync(directory));
      try {
        for (;;) {
          const entry = bounded(() => handle.readSync());
          if (!entry) {
            break;
          }
          visit(entry);
        }
      } finally {
        handle.closeSync();
      }
      const after = checked(directory);
      inspect(() => {
        if (
          after.physical !== before.physical ||
          ["dev", "ino", "ctimeMs", "uid", "mode"].some(
            (key) => after.stat[key] !== before.stat[key],
          )
        ) {
          throw new Error("Published dependency directory changed during traversal");
        }
      });
    };
    // Node also searches this hidden hoist directory. Inspect aliases and bins,
    // not unrelated version trees. Workspace aliases must name a matched importer.
    if (!hiddenChecked) {
      const hidden = join(store, "node_modules");
      if (inspect(() => lstatSync(hidden, { throwIfNoEntry: false }))) {
        const directory = checked(hidden);
        inspect(() => {
          if (directory.physical !== hidden || !directory.stat.isDirectory()) {
            throw new Error("Unqualified published hoist directory");
          }
        });
        each(hidden, (entry) => {
          const path = join(hidden, entry.name);
          if (entry.name.startsWith("@") || entry.name === ".bin") {
            const scope = checked(path);
            inspect(() => {
              if (scope.physical !== path || !scope.stat.isDirectory()) {
                throw new Error("Unqualified published hoist scope");
              }
            });
            each(path, (child) =>
              checked(
                join(path, child.name),
                entry.name === ".bin" ? undefined : `${entry.name}/${child.name}`,
              ),
            );
          } else {
            checked(path, entry.name);
          }
        });
      }
      hiddenChecked = true;
    }
    const moduleRoot = (path) =>
      inspect(() => {
        const parts = path.slice(store.length + 1).split(sep);
        if (!path.startsWith(store + sep) || !parts[0] || parts[1] !== "node_modules") {
          throw new Error("Published dependency is outside the pnpm package layout");
        }
        return join(store, parts[0], "node_modules");
      });
    // Walk only the selected package closure, including file links and .bin.
    // Physical-directory deduplication bounds shared peers and dependency cycles.
    const pending = [moduleRoot(target)];
    while (pending.length) {
      const directory = pending.pop();
      if (visited.has(directory)) {
        continue;
      }
      const { physical, stat } = checked(directory);
      inspect(() => {
        if (!stat.isDirectory() || visited.size >= 10_000) {
          throw new Error("Published dependency closure exceeds its bounds");
        }
      });
      visited.add(physical);
      const parent = dirname(physical);
      if (
        (basename(parent) === "node_modules" &&
          !basename(physical).startsWith(".") &&
          !basename(physical).startsWith("@")) ||
        (basename(parent).startsWith("@") && basename(dirname(parent)) === "node_modules")
      ) {
        const manifest = join(physical, "package.json");
        const pkg = readPackage(physical);
        const require = createRequire(manifest);
        const local = moduleRoot(physical);
        for (const name of new Set([
          ...Object.keys(pkg.dependencies ?? {}),
          ...Object.keys(pkg.peerDependencies ?? {}),
          ...Object.keys(pkg.optionalDependencies ?? {}),
        ])) {
          const lookups = require.resolve.paths(name);
          if (!lookups) {
            continue;
          }
          inspect(() => {
            if (!/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) || name === "." || name === "..") {
              throw new Error("Unqualified published dependency name");
            }
          });
          let present = false;
          let handled = false;
          // Declared dependencies must resolve in this checked package closure.
          // Outside lookups get exact negative metadata checks, never content reads.
          for (const lookup of lookups) {
            inspect(() => {
              // The launched command may use a different cwd than this check.
              if (!isAbsolute(lookup)) {
                throw new Error("Published dependency lookup depends on the execution directory");
              }
            });
            const path = join(lookup, name);
            if (!lookup.startsWith(candidate + sep)) {
              for (const extension of handled ? [""] : ["", ...Object.keys(lookupExtensions)]) {
                bounded(() => {
                  if (lstatSync(path + extension, { throwIfNoEntry: false })) {
                    throw new Error("Published dependency has an unchecked outside fallback");
                  }
                });
              }
              continue;
            }
            if (!bounded(() => lstatSync(path, { throwIfNoEntry: false }))) {
              continue;
            }
            const localLookup = lookup === local || lookup.startsWith(local + sep);
            let selectedPackage;
            let exportsBoundary = false;
            if (localLookup) {
              selectedPackage = checked(path).physical;
              exportsBoundary = readPackage(selectedPackage).exports != null;
              present = true;
            } else if (!handled) {
              assertDependencyTarget(
                inspect(() => realpathSync.native(path)),
                process.argv[3],
              );
            }
            if (!localLookup && handled) {
              pending.push(moduleRoot(checked(path).physical));
              continue;
            }
            const resolved = inspect(() => {
              // Public resolve adds ancestors/globals. This native primitive accepts
              // exactly one lookup root and only reads resolution metadata.
              try {
                return resolveInLookup(name, [lookup]);
              } catch (error) {
                // Exports or invalid-main refusal stops lookup; valid subpaths may remain.
                if (
                  localLookup &&
                  ["ERR_PACKAGE_PATH_NOT_EXPORTED", "MODULE_NOT_FOUND"].includes(error.code)
                ) {
                  return true;
                }
                throw error;
              }
            });
            if (!resolved) {
              if (!localLookup) {
                pending.push(moduleRoot(checked(path).physical));
              }
              continue;
            }
            if (typeof resolved === "string") {
              const entry = checked(resolved).physical;
              inspect(() => {
                if (
                  localLookup &&
                  entry !== selectedPackage &&
                  !entry.startsWith(selectedPackage + sep)
                ) {
                  throw new Error("Published dependency entry escapes its selected package");
                }
              });
            }
            inspect(() => {
              if (!localLookup) {
                throw new Error("Published dependency requires an unchecked fallback");
              }
            });
            handled = true;
            // Without exports, a missing subpath can fall through despite a local
            // bare entry. Check same-name fallback packages in the same bounded walk.
            if (exportsBoundary) {
              break;
            }
          }
          inspect(() => {
            // A declared package can intentionally expose only subpaths. Absence
            // of a root entry is safe when no unchecked candidate fallback resolves.
            if (
              !present &&
              Object.hasOwn(pkg.dependencies ?? {}, name) &&
              !Object.hasOwn(pkg.optionalDependencies ?? {}, name)
            ) {
              throw new Error("Published dependency is missing");
            }
          });
        }
      }
      each(physical, (entry) => {
        const path = join(physical, entry.name);
        // Direct regular children need no path resolution while their physical
        // parent stays bound across traversal. Links and resolution inputs still do.
        const ordinary =
          entry.isFile() &&
          entry.name !== "package.json" &&
          basename(physical) !== "node_modules" &&
          !(basename(physical).startsWith("@") && basename(dirname(physical)) === "node_modules") &&
          !physical.split(sep).includes(".bin");
        const childStat = ordinary ? inspect(() => lstatSync(path)) : undefined;
        if (childStat && !childStat.isFile()) {
          checked(path);
          inspect(() => {
            throw new Error("Published dependency entry changed during traversal");
          });
        }
        const child = childStat ? owned(path, childStat) : checked(path);
        if (child.stat.isDirectory()) {
          pending.push(child.physical);
        }
        if (entry.isSymbolicLink()) {
          pending.push(moduleRoot(child.physical));
        }
      });
    }
  };
  const manifestPath = join(dirname(process.argv[3]), "package.json");
  const manifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, "utf8"))
    : undefined;
  const markdownManifestPath = join(dirname(manifestPath), "packages/markdown-core/package.json");
  const markdownManifest = existsSync(markdownManifestPath)
    ? JSON.parse(readFileSync(markdownManifestPath, "utf8"))
    : undefined;
  const markdownDependencies = markdownManifest
    ? [
        "mdast-util-from-markdown",
        "mdast-util-gfm-table",
        "micromark",
        "micromark-extension-gfm-table",
      ]
    : [];
  // Anchors without a package manifest need only these tooling pins.
  const dependencies = [
    "tsx",
    "zod",
    "minimatch",
    "yaml",
    ...(manifest
      ? [
          "@openclaw/fs-safe",
          "@openclaw/proc-safe",
          "@openclaw/proxyline",
          "acorn",
          "chalk",
          "commander",
          "croner",
          "dotenv",
          "entities",
          "execa",
          "hosted-git-info",
          "iconv-lite",
          "import-meta-resolve",
          "ipaddr.js",
          "jiti",
          "json5",
          "kysely",
          ...markdownDependencies,
          "p-map",
          "partial-json",
          "semver",
          "string-width",
          "tsdown",
          "tslog",
          "typebox",
          "typescript",
          "undici",
          "ws",
        ]
      : []),
  ].map((dependency) => {
    const link = join(process.argv[3], dependency);
    // An older parent or the current supervisor may already have pinned this package.
    // Preserve that installation even if canonical aliases change during the run.
    const present = lstatSync(link, { throwIfNoEntry: false });
    const workspace = markdownDependencies.includes(dependency)
      ? "packages/markdown-core"
      : undefined;
    const installedPath = present
      ? link
      : join(
          workspace ? join(dirname(process.argv[2]), workspace, "node_modules") : process.argv[2],
          dependency,
        );
    const inspectInstalled = (operation) => {
      try {
        return operation();
      } catch {
        console.error(
          `Cannot resolve installed scripts/pr dependency '${dependency}' at ${installedPath}.`,
        );
        console.error(
          "The current trusted wrapper can materialize this anchor’s frozen dependencies; retry from current main or select a matching OPENCLAW_PR_TOOLING_ROOT.",
        );
        // Only dependency drift permits the parent to prepare a frozen installation.
        return process.exit(78);
      }
    };
    const target = inspectInstalled(() => realpathSync(installedPath));
    // Lifetime rejection is not dependency drift. Stop before reading package
    // contents, preserving the owner's reason instead of authorizing an install.
    assertDependencyTarget(target, process.argv[3]);
    if (automatic) {
      const drift = new Error("Published dependency drift");
      try {
        checkPublished(target, (operation) => {
          try {
            return operation();
          } catch {
            throw drift;
          }
        });
      } catch (error) {
        // Unwind nested directory iterators before the existing drift exit.
        // Lifetime failures are never tagged and retain their terminal outcome.
        if (error !== drift) {
          throw error;
        }
        inspectInstalled(() => {
          throw error;
        });
      }
    }
    return inspectInstalled(() => {
      if (!statSync(target).isDirectory()) {
        throw new Error("not a package directory");
      }
      const dependencyManifest = workspace ? markdownManifest : manifest;
      const expectedVersion =
        dependencyManifest?.dependencies?.[dependency] ??
        dependencyManifest?.devDependencies?.[dependency];
      const installed = JSON.parse(readFileSync(join(target, "package.json"), "utf8"));
      if (automatic && installed.name !== dependency) {
        throw new Error("Published dependency name does not match its selected pin");
      }
      const installedVersion = installed.version;
      if (manifest && (!expectedVersion || installedVersion !== expectedVersion)) {
        console.error(
          `Installed scripts/pr dependency '${dependency}' has version ${installedVersion}; the trust anchor requires ${expectedVersion}.`,
        );
        throw new Error("dependency version mismatch");
      }
      return { dependency, target, present };
    });
  });
  assertFresh();
  mkdirSync(process.argv[3], { recursive: !automatic });
  for (const { dependency, target, present } of dependencies) {
    if (automatic && !withinBudget()) {
      throw new Error("Published dependency write budget exhausted");
    }
    if (present) {
      continue;
    }
    // Native junctions avoid Git Bash copying package directories on Windows.
    const link = join(process.argv[3], dependency);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  }
}

async function recover() {
  const { ANCHOR_PREFIX } = await import("./cache-lifetime.mjs");
  const [pr, planPath, planSha, repo, lockRef, lockOid] = process.argv.slice(3);
  const fail = (message) => {
    throw new Error(message);
  };
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const equal = isDeepStrictEqual;
  const identity = (path) => {
    const s = lstatSync(path, { bigint: true });
    return Object.fromEntries(
      ["dev", "ino", "uid", "gid", "mode"].map((key) => [key, String(s[key])]),
    );
  };
  const within = (root, path) => path.startsWith(`${root}${sep}`);
  const physical = (path) => {
    if (
      typeof path !== "string" ||
      resolve(path) !== path ||
      realpathSync(path) !== path ||
      !lstatSync(path).isDirectory()
    ) {
      fail("Expected a physical directory");
    }
    return path;
  };
  const run = (binary, args, options = {}) => {
    const result = spawnSync(binary, args, {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    });
    if (result.error || result.signal || result.status !== 0) {
      fail("Recovery prerequisite command failed");
    }
    return result.stdout;
  };
  const git = (root, args) => run(process.env.OPENCLAW_PR_GIT, ["-C", root, ...args]).trimEnd();
  const assertLock = () => {
    if (
      lockRef !== `refs/openclaw/pr-operation-locks/${pr}` ||
      !/^[a-f0-9]{40}$/.test(lockOid ?? "") ||
      git(repo, ["rev-parse", "--verify", lockRef]) !== lockOid
    ) {
      fail("Recovery does not hold the PR lock");
    }
    const owner = git(repo, ["cat-file", "blob", lockOid]);
    const supervisor = process.env.OPENCLAW_PR_LOCK_SUPERVISOR_PID;
    if (!/^[1-9][0-9]*$/.test(supervisor ?? "")) {
      fail("Recovery supervisor is absent");
    }
    const birth = run("bash", [
      "-c",
      'source "$1"; pr_operation_lock_process_birth "$2"',
      "recovery-owner",
      fileURLToPath(new URL("./operation-lock.sh", import.meta.url)),
      supervisor,
    ]).trim();
    if (
      !owner.split("\n").includes(`pgid=${process.ppid}`) ||
      !owner.split("\n").includes(`supervisor_pid=${supervisor}`) ||
      !owner.split("\n").includes(`supervisor_birth=${birth}`)
    ) {
      fail("Recovery lock belongs to another operation");
    }
  };
  const bytes = readFileSync(planPath);
  if (!/^[a-f0-9]{64}$/.test(planSha ?? "") || sha(bytes) !== planSha) {
    fail("Recovery plan seal differs");
  }
  const plan = JSON.parse(bytes);
  if (plan.version !== 1 || String(plan.pr) !== pr || !/^[a-f0-9]{40}$/.test(plan.revision ?? "")) {
    fail("Invalid recovery identity");
  }
  if (
    process.platform !== "linux" ||
    !equal(plan.runtime, {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
    })
  ) {
    fail("Recovery runtime differs from qualified runtime");
  }
  assertLock();
  const anchor = physical(plan.anchor.path);
  const donor = physical(plan.donor.path);
  const live = physical(join(anchor, "node_modules"));
  if (
    (!basename(anchor).startsWith(ANCHOR_PREFIX) &&
      !basename(anchor).startsWith("openclaw-pr-anchor.")) ||
    anchor === dirname(dirname(dirname(fileURLToPath(import.meta.url)))) ||
    anchor === donor ||
    within(anchor, donor) ||
    within(donor, anchor) ||
    !equal(identity(anchor), plan.anchor.identity) ||
    !equal(identity(donor), plan.donor.identity) ||
    !equal(identity(dirname(anchor)), plan.anchor.parentIdentity) ||
    !equal(identity(dirname(donor)), plan.donor.parentIdentity)
  ) {
    fail("Recovery directory identity differs");
  }
  const owned = (path) => {
    const s = lstatSync(path);
    if (s.uid !== process.getuid() || s.gid !== process.getgid()) {
      fail("Recovery directory ownership differs");
    }
  };
  owned(anchor);
  owned(live);
  if (
    git(donor, ["rev-parse", "--show-toplevel"]) !== donor ||
    git(donor, ["rev-parse", "HEAD"]) !== plan.revision ||
    git(donor, ["rev-parse", "--is-shallow-repository"]) !== "false" ||
    git(donor, ["config", "--bool", "--default=false", "--get", "core.sparseCheckout"]) !==
      "false" ||
    git(donor, ["config", "--bool", "--default=false", "--get", "remote.origin.promisor"]) !==
      "false" ||
    git(donor, ["status", "--porcelain", "--untracked-files=all"]) !== "" ||
    git(donor, ["remote", "get-url", "origin"]) !== git(repo, ["remote", "get-url", "origin"])
  ) {
    fail("Donor is not the clean frozen repository checkout");
  }
  git(repo, ["merge-base", "--is-ancestor", plan.revision, "refs/remotes/origin/main"]);
  const modules = physical(join(donor, "node_modules"));
  const store = physical(join(modules, ".pnpm"));
  owned(modules);
  owned(store);
  const installMetadata = [
    [join(modules, ".modules.yaml"), plan.donor.modulesSha256],
    [join(store, "lock.yaml"), plan.donor.installLockSha256],
  ];
  for (const [path, expected] of installMetadata) {
    if (!lstatSync(path).isFile() || sha(readFileSync(path)) !== expected) {
      fail("Donor install metadata differs");
    }
  }
  const donorManifest = JSON.parse(readFileSync(join(donor, "package.json")));
  const packageManager = donorManifest.packageManager?.split("+")[0];
  const { parse } = await import("yaml");
  const installed = parse(readFileSync(join(modules, ".modules.yaml"), "utf8"));
  if (
    !packageManager ||
    installed.packageManager !== packageManager ||
    installed.nodeLinker !== "isolated" ||
    installed.virtualStoreDir !== ".pnpm"
  ) {
    fail("Donor package manager or layout differs");
  }

  // Verify the frozen source closure against Git, including its own inventory.
  // No helper from the target is executed before all these bytes are admitted.
  const inventory = git(repo, [
    "show",
    `${plan.revision}:scripts/pr-lib/wrapper-components.txt`,
  ]).split("\n");
  const components = ["scripts/pr", "scripts/pr-lib", ...inventory];
  if (
    components.some(
      (path) =>
        !path || path.startsWith("/") || path.split("/").some((p) => p === ".." || p === "."),
    )
  ) {
    fail("Invalid frozen inventory");
  }
  const listing = git(repo, ["ls-tree", "-r", "-z", plan.revision, "--", ...components])
    .split("\0")
    .filter(Boolean);
  const frozen = [];
  for (const row of listing) {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(row);
    if (!match) {
      fail("Unsupported frozen source entry");
    }
    const [, mode, oid, name] = match;
    const path = join(anchor, name);
    if (
      realpathSync(path) !== path ||
      !lstatSync(path).isFile() ||
      (lstatSync(path).mode & 0o100) !== (mode === "100755" ? 0o100 : 0)
    ) {
      fail("Frozen source path or mode differs");
    }
    const data = readFileSync(path);
    if (createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex") !== oid) {
      fail("Frozen source bytes differ");
    }
    frozen.push([path, sha(data), identity(path)]);
  }
  for (const required of ["scripts/pr-lib/materialize-dependencies.mjs", "package.json"]) {
    if (!frozen.some(([path]) => path === join(anchor, required))) {
      fail("Frozen materializer or manifest is absent");
    }
  }
  const projection = (directory) => {
    const entries = {};
    const visit = (path, name) => {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        entries[name] = { ...identity(path), target: readlinkSync(path) };
      } else if (stat.isDirectory() && (name === "" || /^@[^/]+$/.test(name))) {
        owned(path);
        entries[name] = identity(path);
        for (const child of readdirSync(path).toSorted()) {
          visit(join(path, child), name ? `${name}/${child}` : child);
        }
      } else {
        fail("Projection contains package contents or unrelated entries");
      }
    };
    visit(directory, "");
    return entries;
  };
  const original = projection(live);
  if (!equal(original, plan.anchor.projection)) {
    fail("Projection preimage differs");
  }

  const stage = mkdtempSync(join(anchor, ".pr-dependency-recovery-"));
  // Keep both directories on every outcome. The calling owner retains this
  // stdout before dispatch and reconciles identities after an interrupted call.
  const record = (state, extra = {}) =>
    writeSync(
      1,
      `${JSON.stringify({
        state,
        pr,
        planSha256: planSha,
        anchor,
        live,
        stage,
        ...extra,
      })}\n`,
    );
  record("staging", { original: original[""], staged: identity(stage) });
  const frozenHelper = join(anchor, "scripts/pr-lib/materialize-dependencies.mjs");
  run(process.execPath, [frozenHelper, modules, stage]);
  const staged = projection(stage);
  const names = Object.keys(staged).filter((name) => staged[name].target !== undefined);
  if (
    !equal(names.toSorted(), Object.keys(plan.donor.packages).toSorted()) ||
    Object.keys(original).some((name) => !(name in staged))
  ) {
    fail("Projection is not the frozen selective dependency set");
  }
  const visited = new Set();
  const dependenciesIn = (directory) => {
    const resolved = realpathSync(directory);
    if (!within(store, resolved) || !lstatSync(resolved).isDirectory()) {
      fail("Dependency escapes the isolated installation");
    }
    for (const entry of readdirSync(resolved)) {
      if (entry === ".bin") {
        continue;
      }
      const path = join(resolved, entry);
      for (const packagePath of entry.startsWith("@")
        ? readdirSync(path).map((name) => join(path, name))
        : [path]) {
        closure(realpathSync(packagePath));
      }
    }
  };
  const closure = (target) => {
    if (
      !within(store, target) ||
      realpathSync(target) !== target ||
      !lstatSync(target).isDirectory()
    ) {
      fail("Dependency escapes the isolated installation");
    }
    if (visited.has(target)) {
      return;
    }
    visited.add(target);
    const packageModules = target.slice(
      0,
      target.indexOf(`${sep}node_modules${sep}`, store.length) + 13,
    );
    if (!packageModules.endsWith(`${sep}node_modules`)) {
      fail("Dependency is outside the isolated package layout");
    }
    dependenciesIn(packageModules);
    const nested = join(target, "node_modules");
    if (lstatSync(nested, { throwIfNoEntry: false })) {
      dependenciesIn(nested);
    }
  };
  for (const name of names) {
    if (staged[name].target !== plan.donor.packages[name]) {
      fail("Qualified package path differs");
    }
    closure(staged[name].target);
  }
  for (const [name, entry] of Object.entries(staged)) {
    if (entry.target === undefined) {
      chmodSync(join(stage, name), Number(original[name]?.mode ?? entry.mode) & 0o7777);
    }
  }
  const replacement = projection(stage);
  const assertFrozen = () => {
    for (const [path, expected, before] of frozen) {
      if (!equal(identity(path), before) || sha(readFileSync(path)) !== expected) {
        fail("Frozen source changed during recovery");
      }
    }
  };
  const unchanged = () => {
    assertLock();
    if (
      !equal(identity(anchor), plan.anchor.identity) ||
      !equal(identity(dirname(anchor)), plan.anchor.parentIdentity) ||
      !equal(projection(live), original) ||
      !equal(projection(stage), replacement)
    ) {
      fail("Recovery identities changed before exchange");
    }
    assertFrozen();
    if (
      !equal(identity(donor), plan.donor.identity) ||
      git(donor, ["rev-parse", "HEAD"]) !== plan.revision
    ) {
      fail("Donor identity changed during recovery");
    }
    for (const [path, expected] of installMetadata) {
      if (sha(readFileSync(path)) !== expected) {
        fail("Donor install changed during recovery");
      }
    }
  };
  unchanged();
  record("exchange-ready", { original: original[""], replacement: replacement[""] });
  const exchange = spawnSync("mv", ["--exchange", "--no-copy", "-T", "--", stage, live], {
    encoding: "utf8",
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let state = "unknown";
  try {
    if (equal(identity(live), replacement[""]) && equal(identity(stage), original[""])) {
      state = "exchanged";
    } else if (equal(identity(live), original[""]) && equal(identity(stage), replacement[""])) {
      state = "unchanged";
    }
  } catch {
    /* Preserve both paths and let the native owner reconcile. */
  }
  record(state, { exitCode: exchange.status, signal: exchange.signal });
  if (state !== "exchanged") {
    fail("Exchange not confirmed; retain both paths and reconcile before any resume; do not retry");
  }
  assertLock();
  if (!equal(projection(live), replacement) || !equal(projection(stage), original)) {
    fail("Exchanged projection differs; resume remains blocked");
  }
  assertFrozen();
  run(process.execPath, [frozenHelper, modules, live]);
  record("complete", {
    original: original[""],
    installed: replacement[""],
    packages: names.length,
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Recovery runs from the current trusted wrapper, under its actual PR lock.
  // The retained anchor is data; its own materializer still owns package selection.
  if (process.argv[2] === "--recover") {
    try {
      await recover();
    } catch (error) {
      console.error(`Tooling recovery refused: ${error.message}`);
      process.exit(1);
    }
    process.exit(0);
  }
  await materializeDependencies();
}
