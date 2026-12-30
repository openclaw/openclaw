import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, mkdirSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";

const usage = `Usage: node scripts/perf/empty-source-fork-fixture.mjs <new-root> [--history <bare-repo>]

Prepare an empty-source/fork retry fixture without production data or network.
Reuse a synthetic history read-only or build 20,001 commits and 62,000 stable
paths (1.116 GB logical content, deduplicated and never checked out).
See scripts/perf/README.md for the macOS sequential-fork measurement. Use a new
output directory for each trial. The successor should offer the first commit,
fetch only the new commit and preserve HEAD.`;

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: { history: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
} catch (error) {
  console.error(error.message, "\n" + usage);
  process.exit(2);
}
const { positionals, values } = parsed;
if (values.help) {
  console.log(usage);
  process.exit(0);
}
if (positionals.length !== 1) {
  console.error(usage);
  process.exit(2);
}

const identity = "Fixture <fixture@example.invalid>";
const stablePaths = 62_000;
const content = "synthetic workspace\n".padEnd(18_000, "x");
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "file",
  GIT_NO_LAZY_FETCH: "1",
  GIT_CONFIG_PARAMETERS: "'gc.auto=0' 'maintenance.auto=false'",
};

function git(cwd, args, input) {
  return execFileSync("git", ["-C", cwd, ...args], { env, input, encoding: "utf8" }).trim();
}

function* historyCommands() {
  yield `blob\nmark :1\ndata ${content.length}\n${content}\n`;
  yield `commit refs/heads/main\ncommitter ${identity} 1700000000 +0000\ndata 4\nbase\n`;
  for (let i = 0; i < stablePaths; i++) {
    yield `M 100644 :1 files/${Math.floor(i / 1000)}/file-${i}.txt\n`;
  }
  yield "\n";
  for (let i = 0; i < 20_000; i++) {
    const payload = `synthetic revision ${i}\n`;
    yield `commit refs/heads/main\ncommitter ${identity} ${1700000001 + i} +0000\ndata 7\nhistory\nM 100644 inline history/d0/d1/d2/d3/d4/file.txt\ndata ${payload.length}\n${payload}\n`;
  }
}

function commit(repo, tree, parent, message) {
  const headers = [`tree ${tree}`];
  if (parent) {
    headers.push(`parent ${parent}`);
  }
  headers.push(`author ${identity} 0 +0000`, `committer ${identity} 0 +0000`, "", message, "");
  const raw = headers.join("\n");
  const args = ["hash-object", "-t", "commit", "--stdin"];
  const id = git(repo, args, raw);
  if (git(repo, ["cat-file", "--batch-check=%(objectname)"], id + "\n") === id) {
    return id;
  }
  return git(repo, [...args, "-w"], raw);
}

function resolveFixturePath(input, links = new Set()) {
  const dirname = path.dirname(input);
  try {
    return realpathSync.native(input);
  } catch (error) {
    if (dirname === input || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) {
      throw error;
    }
  }
  const parent = resolveFixturePath(dirname, links);
  const resolved = path.join(parent, path.basename(input));
  if (!lstatSync(resolved, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return resolved;
  }
  if (links.has(resolved)) {
    throw new Error(`Circular fixture path: ${resolved}`);
  }
  const target = readlinkSync(resolved);
  return resolveFixturePath(
    path.isAbsolute(target) ? target : `${parent}${path.sep}${target}`,
    new Set(links).add(resolved),
  );
}

const root = resolveFixturePath(positionals[0] || ".");
mkdirSync(root);
const remote = path.join(root, "origin.git");
const history = values.history === undefined ? null : resolveFixturePath(values.history || ".");
if (history) {
  git(root, ["clone", "--bare", "--shared", history, remote]);
} else {
  git(root, ["init", "--bare", "--initial-branch=main", remote]);
  const child = spawn("git", ["-C", remote, "fast-import", "--quiet"], {
    env,
    stdio: ["pipe", "inherit", "inherit"],
  });
  const [, [code, signal]] = await Promise.all([
    pipeline(historyCommands(), child.stdin),
    once(child, "close"),
  ]);
  if (code !== 0) {
    throw new Error(`git fast-import failed (${signal ?? code})`);
  }
}

git(remote, ["config", "uploadpack.allowFilter", "true"]);
git(remote, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
const upstream = git(remote, ["rev-parse", "HEAD"]);
const tree = git(remote, ["rev-parse", "HEAD^{tree}"]);
const first = commit(remote, tree, upstream, "fork first");
const second = commit(remote, tree, first, "fork successor");
git(remote, ["update-ref", "refs/heads/fork", second]);

const seed = path.join(root, "seed");
git(root, ["init", "--initial-branch=main", seed]);
const synthetic = commit(seed, git(seed, ["mktree"], ""), null, "empty workspace");
git(seed, ["update-ref", "refs/heads/main", synthetic]);
git(seed, ["config", "gc.auto", "0"]);
git(seed, ["config", "maintenance.auto", "false"]);
git(seed, ["config", "fetch.unpackLimit", "1"]);

const shape = {
  upstream,
  first,
  second,
  synthetic,
  stablePaths,
  logicalStableBytes: stablePaths * content.length,
  historyReused: history,
  historyCommits: Number(git(remote, ["rev-list", "--count", upstream])),
  gitVersion: git(remote, ["--version"]),
};
writeFileSync(path.join(root, "shape.json"), JSON.stringify(shape, null, 2) + "\n");
console.log(JSON.stringify(shape));
