import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { pnpmLockfileDocuments } from "../lib/pnpm-lockfile-documents.mjs";
import {
  resolveToolingRoot,
  toolingDependencyOptionsFromRoot,
} from "../lib/tooling-dependencies.mjs";
import { dependencyInputRows, materializeDependencies } from "./acquire-dependencies.mjs";
import { privateDependencyDonor } from "./cache-lifetime.mjs";

const helperRoot = dirname(fileURLToPath(import.meta.url));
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
const git = (root, args) =>
  execFileSync(process.env.OPENCLAW_PR_GIT || "git", ["-C", root, ...args], {
    env: gitEnv,
    encoding: "utf8",
    timeout: 300_000,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();

function inputsMatch(root, rows, audit) {
  const expected = new Set();
  for (const row of rows) {
    const match = /^(100644|100755|120000) blob ([a-f0-9]{40})\t([^\0]+)$/.exec(row);
    if (!match) {
      throw new Error("Unsupported dependency input.");
    }
    const [, mode, oid, name] = match;
    expected.add(name);
    const path = join(root, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    const bytes =
      mode === "120000"
        ? stat?.isSymbolicLink()
          ? Buffer.from(readlinkSync(path))
          : undefined
        : stat?.isFile() && Boolean(stat.mode & 0o100) === (mode === "100755")
          ? readFileSync(path)
          : undefined;
    if (
      !bytes ||
      createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") !== oid
    ) {
      return false;
    }
  }
  const names = new Set(
    git(root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
      .split("\0")
      .filter(Boolean),
  );
  // These files can be ignored locally while still changing pnpm's install policy.
  for (const name of [".npmrc", ".pnpmfile.cjs", ".pnpmfile.mjs"]) {
    if (lstatSync(join(root, name), { throwIfNoEntry: false })) {
      names.add(name);
    }
  }
  return dependencyInputRows(
    [...names].map((name) => `\t${name}`),
    audit,
  ).every((row) => expected.has(row.slice(1)));
}

function launchArguments(checkout, consumer, root, tsx, anchor) {
  const tooling = toolingDependencyOptionsFromRoot(checkout, consumer, root, { tsx, anchor });
  return [...tooling.execArgv, ...(tsx ? ["--import", tooling.tsxImport] : [])];
}

function qualifyInputs(checkout, canonical, revision) {
  const audit = JSON.parse(
    git(canonical, ["show", `${revision}:scripts/pr-lib/dependency-inputs.json`]),
  );
  const rows = dependencyInputRows(
    git(canonical, ["ls-tree", "-r", "-z", revision]).split("\0").filter(Boolean),
    audit,
  );
  if (!inputsMatch(checkout, rows, audit)) {
    throw new Error(
      "Dependency install inputs differ from trusted main. Use an independently installed checkout for changed manifests, lockfiles or lifecycle inputs.",
    );
  }
}

function plan(checkoutPath, consumer, mode) {
  const checkout = realpathSync(checkoutPath);
  const root = resolveToolingRoot(checkout);
  const privateDonor = privateDependencyDonor(root, join(checkout, "node_modules"));
  const tsx = mode === "tsx";
  let installedMatches = false;
  try {
    const modules = realpathSync(join(root, "node_modules"));
    const lock = realpathSync(join(modules, ".pnpm/lock.yaml"));
    installedMatches =
      !privateDonor &&
      lock.startsWith(`${modules}${sep}`) &&
      pnpmLockfileDocuments(readFileSync(lock, "utf8")).dependencies ===
        pnpmLockfileDocuments(readFileSync(join(checkout, "pnpm-lock.yaml"), "utf8")).dependencies;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
      throw error;
    }
  }
  if (installedMatches) {
    // Borrowing executes no lifecycle code. Candidate source stays editable;
    // the import hook still qualifies each caller's exact pins and containment.
    try {
      return { tooling: toolingDependencyOptionsFromRoot(checkout, consumer, root, { tsx }) };
    } catch (error) {
      if (!["OPENCLAW_TOOLING_DEPENDENCY_DRIFT", "ENOENT", "ENOTDIR"].includes(error.code)) {
        throw error;
      }
    }
  }
  const canonical = realpathSync(
    dirname(git(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"])),
  );
  // Execute the working source, but install only a main-ancestry snapshot with
  // identical install inputs. Dirty/fork lifecycle code never runs during install.
  const revision = git(checkout, ["merge-base", "HEAD", "refs/remotes/origin/main"]);
  if (!/^[a-f0-9]{40}$/.test(revision)) {
    throw new Error("Missing trusted main dependency revision.");
  }
  qualifyInputs(checkout, canonical, revision);
  return { checkout, consumer, canonical, revision, tsx };
}

function acquire(anchor) {
  const selected = JSON.parse(readFileSync(join(anchor, "tooling-plan.json"), "utf8"));
  const { checkout, consumer, canonical, revision, tsx } = selected;
  for (const name of ["package.json", "packages/markdown-core/package.json"]) {
    const source = git(canonical, ["ls-tree", revision, "--", name]);
    if (!source) {
      continue;
    }
    const target = join(anchor, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, git(canonical, ["show", `${revision}:${name}`]));
  }
  // The PR owner receives a sanitized Git context just as its install child does.
  for (const key of Object.keys(process.env)) {
    if (!(key in gitEnv)) {
      delete process.env[key];
    }
  }
  const root = materializeDependencies(
    join(helperRoot, "materialize-dependencies.mjs"),
    canonical,
    join(anchor, "node_modules"),
    revision,
    {
      frozen: true,
      materialize(installed, destination) {
        launchArguments(checkout, consumer, installed, tsx, dirname(destination));
        mkdirSync(destination, { recursive: true });
        return true;
      },
    },
  );
  qualifyInputs(checkout, canonical, revision);
  writeFileSync(
    join(anchor, "tooling-arguments.json"),
    JSON.stringify(launchArguments(checkout, consumer, root, tsx, anchor)),
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === "plan") {
      process.stdout.write(JSON.stringify(plan(...process.argv.slice(3))));
    } else if (process.argv[2] === "acquire") {
      acquire(process.argv[3]);
    } else {
      throw new Error("Expected plan or acquire.");
    }
  } catch (error) {
    console.error(`Tooling dependency acquisition refused: ${error.message}`);
    process.exitCode = 1;
  }
}
