import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  claimCreatedAnchor,
  dependencyCacheRoot,
  holdDependencyCache,
  publishDependencyCache,
  stageDependencyCache,
  sweepDependencyCaches,
  privateDependencyDonor,
  withDependencyCacheLock,
} from "./cache-lifetime.mjs";
import { bindGitInvocation } from "./git-invocation.mjs";
const helperRoot = dirname(fileURLToPath(import.meta.url));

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

export function dependencyInputRows(rows, audit) {
  const names = rows.map((row) => row.slice(row.indexOf("\t") + 1));
  const codeInputs = [...audit.files, ...audit.directories];
  const inputs = rows.filter((row, index) => {
    const name = names[index];
    return (
      audit.files.includes(name) ||
      name === "pnpm-lock.yaml" ||
      name.startsWith("patches/") ||
      /(?:^|\/)(?:package\.json|\.npmrc|\.pnpmfile\.[cm]js|pnpm-workspace\.yaml)$/.test(name) ||
      (name.endsWith("/tsconfig.json") &&
        codeInputs.some((input) => input.startsWith(name.slice(0, -"tsconfig.json".length)))) ||
      (audit.directories.some((directory) => name.startsWith(`${directory}/`)) &&
        /\.(?:ts|mts|mjs|js|json)$/.test(name) &&
        !/\.(?:test|spec)\./.test(name))
    );
  });
  return inputs;
}

function dependencyKey(rows, tree, audit) {
  let identity = tree;
  if (
    audit &&
    audit.runtime.platform === process.platform &&
    audit.runtime.arch === process.arch &&
    audit.runtime.modules === process.versions.modules
  ) {
    const names = rows.map((row) => row.slice(row.indexOf("\t") + 1));
    const inputs = dependencyInputRows(rows, audit);
    // Changed executable inputs may read new source paths. Keep the original
    // full-tree contract until their read set (including dependency hooks) is audited.
    const digest = createHash("sha256").update(inputs.join("\0")).digest("hex");
    if (digest === audit.auditSha256 && !names.some((name) => name.startsWith("dist/"))) {
      identity = [
        inputs,
        audit.presence.map((path) =>
          names.some((name) => name === path || name.startsWith(`${path}/`)),
        ),
      ];
    }
  }
  return createHash("sha256")
    .update(JSON.stringify([identity, process.platform, process.arch, process.versions.modules]))
    .digest("hex");
}

export function materializeDependencies(
  owner,
  canonicalPath,
  destinationPath,
  revision,
  { frozen = false, materialize: qualify } = {},
) {
  if (process.env.OPENCLAW_PR_CACHE_COLLECTION_PID !== String(process.ppid)) {
    try {
      sweepDependencyCaches();
    } catch (error) {
      console.error(`Warning: retaining PR dependency cache entries: ${error.message}`);
    }
  }
  const canonical = realpathSync(canonicalPath);
  const destination = resolve(destinationPath);
  const gitBinary = process.env.OPENCLAW_PR_GIT;
  const git = (root, args) =>
    execFileSync(gitBinary, ["-C", root, ...args], {
      encoding: "utf8",
      timeout: 300_000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  const config = (root, key, type = "--path") => {
    const result = spawnSync(gitBinary, ["-C", root, "config", type, "--get", key], {
      encoding: "utf8",
      timeout: 300_000,
    });
    if (result.status === 1) {
      return "";
    }
    if (result.status !== 0) {
      throw new Error(`Cannot read Git setting ${key} in ${root}.`);
    }
    return result.stdout.trim();
  };
  const materialize =
    qualify ??
    ((installed, target) => {
      const result = spawnSync(process.execPath, [owner, join(installed, "node_modules"), target], {
        encoding: "utf8",
        stdio: ["ignore", "inherit", "pipe"],
      });
      if (result.stderr) {
        process.stderr.write(result.stderr);
      }
      if (result.error) {
        throw result.error;
      }
      // Historical anchors returned 1 instead of 78 for the same refusal.
      const drift =
        result.status === 78 ||
        (result.status === 1 &&
          /^Installed scripts\/pr dependency '[^\r\n]+' has version [^\r\n]+; the trust anchor requires [^\r\n]+\.$/m.test(
            result.stderr,
          ));
      if (result.status !== 0 && !drift) {
        throw new Error(`Dependency materialization failed in ${target}.`);
      }
      return result.status === 0;
    });
  const preflight = (installed) => {
    try {
      return privateDependencyDonor(installed, destination);
    } catch (error) {
      throw new Error(`Dependency materialization failed in ${destination}: ${error.message}`, {
        cause: error,
      });
    }
  };
  if (!frozen) {
    const requested =
      process.env.OPENCLAW_PR_TOOLING_ROOT || config(canonical, "openclaw.pr.toolingRoot");
    const root = realpathSync(resolve(canonical, requested || "."));
    if (requested) {
      if (
        git(root, ["rev-parse", "--is-inside-work-tree"]) !== "true" ||
        realpathSync(git(root, ["rev-parse", "--show-toplevel"])) !== root ||
        config(root, "core.sparseCheckout", "--bool") === "true" ||
        repository(git(root, ["remote", "get-url", "origin"]), root) !==
          repository(git(canonical, ["remote", "get-url", "origin"]), canonical)
      ) {
        throw new Error(`Tooling root must be a full Git work tree of this repository: ${root}`);
      }
      console.error(`scripts/pr tooling root: ${root}`);
    }
    // Supervised reentry inherits pins, not the creator's FD9. Let the selected
    // helper validate those pins before considering any external private donor.
    if (existsSync(destination)) {
      preflight(dirname(destination));
      if (materialize(dirname(destination), destination)) {
        return dirname(destination);
      }
    }
    const privateDonor = preflight(root);
    if (!privateDonor && materialize(root, destination)) {
      return root;
    }
  }

  // The wrapper has already authenticated this source and verified its extracted
  // inventory. Recheck ancestry and manifest identity before executing install hooks.
  if (!/^[a-f0-9]{40}$/.test(revision ?? "")) {
    throw new Error("Missing verified dependency anchor.");
  }
  git(canonical, ["merge-base", "--is-ancestor", revision, "refs/remotes/origin/main"]);
  for (const name of ["package.json", "packages/markdown-core/package.json"]) {
    const path = join(dirname(destination), name);
    if (name !== "package.json" && !existsSync(path)) {
      continue;
    }
    if (readFileSync(path, "utf8").trimEnd() !== git(canonical, ["show", `${revision}:${name}`])) {
      throw new Error(`Dependency manifest differs from verified anchor: ${name}`);
    }
  }
  const tree = git(canonical, ["rev-parse", `${revision}^{tree}`]);
  const sourceRows = git(canonical, ["ls-tree", "-r", "-z", revision]).split("\0").filter(Boolean);
  const auditPath = join(dirname(owner), "dependency-inputs.json");
  // Older retained wrappers without a read-set audit keep full-tree isolation.
  const audit = existsSync(auditPath) ? JSON.parse(readFileSync(auditPath, "utf8")) : null;
  const key = dependencyKey(sourceRows, tree, audit);
  const cache = dependencyCacheRoot();
  const entry = join(cache, key);
  const anchor = claimCreatedAnchor(dirname(destination), process.ppid);
  const use = (lock) => holdDependencyCache(lock, entry, anchor);
  if (!withDependencyCacheLock(cache, use)) {
    const stage = withDependencyCacheLock(cache, (lock) =>
      stageDependencyCache(lock, entry, anchor),
    );
    try {
      execFileSync(
        "python3",
        ["-I", "-B", join(helperRoot, "export-tree.py"), gitBinary, canonical, revision, stage],
        { stdio: "inherit" },
      );
      // Verify exported bytes, including symlinks, before any package lifecycle runs.
      const sourcePaths = new Set();
      for (const row of sourceRows) {
        const match = /^(100644|100755|120000) blob ([a-f0-9]{40})\t([^\0]+)$/.exec(row);
        if (!match) {
          throw new Error("Unsupported frozen install source entry.");
        }
        const [, mode, oid, name] = match;
        sourcePaths.add(name);
        const path = join(stage, name);
        const stat = lstatSync(path);
        const data =
          mode === "120000"
            ? stat.isSymbolicLink()
              ? Buffer.from(readlinkSync(path))
              : null
            : stat.isFile() && Boolean(stat.mode & 0o100) === (mode === "100755")
              ? readFileSync(path)
              : null;
        if (
          !data ||
          createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex") !== oid
        ) {
          throw new Error(`Frozen install source differs: ${name}`);
        }
      }
      const verifyInventory = (directory, prefix = "") => {
        for (const child of readdirSync(directory)) {
          const name = prefix + child;
          const path = join(directory, child);
          if (lstatSync(path).isDirectory()) {
            verifyInventory(path, `${name}/`);
          } else if (!sourcePaths.has(name)) {
            throw new Error(`Unexpected frozen install source: ${name}`);
          }
        }
      };
      verifyInventory(stage);
      console.error(`Installing frozen scripts/pr dependencies for ${revision}.`);
      const bin = join(stage, ".pr-bin");
      mkdirSync(bin, { mode: 0o700 });
      const { env: installEnv } = bindGitInvocation(bin, gitBinary);
      // Lifecycle Git calls must not inherit a hook's checkout or index ownership.
      for (const name of [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_PREFIX",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      ]) {
        delete installEnv[name];
      }
      const installed = spawnSync(
        "pnpm",
        ["-C", stage, "install", "--frozen-lockfile", "--prefer-offline"],
        {
          stdio: "inherit",
          env: installEnv,
        },
      );
      rmSync(bin, { recursive: true });
      if (installed.error) {
        throw installed.error;
      }
      // Validation writes pins; keep them outside the install that will move.
      const check = join(stage, ".pr-dependency-check");
      if (installed.status !== 0 || !materialize(stage, check)) {
        throw new Error("Frozen dependency installation failed.");
      }
      rmSync(check, { recursive: true });
      withDependencyCacheLock(cache, (lock) => publishDependencyCache(lock, stage, entry, anchor));
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  // The durable hold protects the installation while projection runs; a child
  // helper must never keep the global metadata mutex across process execution.
  if (!materialize(entry, destination)) {
    throw new Error("Cached dependencies do not match the trust anchor.");
  }
  console.error(`Using frozen scripts/pr dependency installation: ${entry}`);
  return entry;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    materializeDependencies(...process.argv.slice(2));
  } catch (error) {
    console.error(`Dependency materialization refused: ${error.message}`);
    process.exitCode = 1;
  }
}
