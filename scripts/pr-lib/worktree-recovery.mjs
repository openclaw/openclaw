import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { configureFsSafeNative, getFsSafeNativeStatus } from "@openclaw/fs-safe/config";
import { root as openRoot } from "@openclaw/fs-safe/root";
import { isDirectRunUrl } from "../lib/direct-run.mjs";
import { projectDependencyInputs } from "./materialize-dependencies.mjs";
import { readRegular, requireOperationOwner } from "./preparation-state.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const encode = (value) => Buffer.from(JSON.stringify(value) + "\n");
const oid = /^[a-f0-9]{40}$/u;
const seal = /^[a-f0-9]{64}$/u;
const MAX_PLAN_BYTES = 64 * 1024 * 1024;
const MAX_FILES = 100_000;
const MAX_BYTES = 2 * 1024 * 1024 * 1024;
const RESERVE_BYTES = 64 * 1024 * 1024;
const protectedOutputComponents = new Set([
  ".git",
  ".local",
  "node_modules",
  ".ssh",
  ".gnupg",
  ".codex",
  ".openclaw",
]);
const reservedTrackedComponents = new Set([".git", ".local", "node_modules"]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function stat(file) {
  try {
    return fs.lstatSync(file, { bigint: true });
  } catch (error) {
    if (error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function identity(file, content = false) {
  const before = stat(file);
  assert(before, `Missing recovery witness: ${file}`);
  const kind = before.isFile()
    ? "file"
    : before.isSymbolicLink()
      ? "link"
      : before.isDirectory()
        ? "directory"
        : "special";
  assert(
    kind !== "special" && (kind !== "file" || before.nlink === 1n),
    "Unsupported recovery entry",
  );
  const result = {
    kind,
    dev: String(before.dev),
    ino: String(before.ino),
    mode: String(before.mode),
    uid: String(before.uid),
    gid: String(before.gid),
  };
  if (content) {
    assert(kind !== "directory", "Expected a tracked leaf");
    result.bytes = String(before.size);
    result.mtime = String(before.mtimeNs);
    result.ctime = String(before.ctimeNs);
    if (kind === "link") {
      result.sha256 = digest(fs.readlinkSync(file, { encoding: "buffer" }));
    } else {
      const hash = createHash("sha256");
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        assert(
          opened.dev === before.dev && opened.ino === before.ino,
          "Recovery file changed while opening",
        );
        const chunk = Buffer.alloc(64 * 1024);
        for (let count; (count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
          hash.update(chunk.subarray(0, count));
        }
      } finally {
        fs.closeSync(fd);
      }
      result.sha256 = hash.digest("hex");
    }
    const after = stat(file);
    assert(
      after &&
        ["dev", "ino", "mode", "size", "mtimeNs", "ctimeNs"].every(
          (key) => before[key] === after[key],
        ),
      "Recovery entry changed while reading",
    );
  }
  return result;
}

function metadata(file) {
  const value = stat(file);
  assert(value, "Recovery witness disappeared");
  return ["dev", "ino", "mode", "size", "mtimeNs", "ctimeNs"].map((key) => String(value[key]));
}

function same(actual, expected, message) {
  assert(JSON.stringify(actual) === JSON.stringify(expected), message);
}

function trackedPath(name) {
  assert(
    typeof name === "string" &&
      name &&
      !name.includes("\\") &&
      !Array.from(name).some(
        (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
      ),
    "Invalid recovery path",
  );
  assert(
    name
      .split("/")
      .every(
        (part) =>
          part &&
          part !== "." &&
          part !== ".." &&
          !reservedTrackedComponents.has(part.toLowerCase()),
      ),
    "Reserved recovery path",
  );
  return name;
}

function context(pr, root, lockRef, lockOid, workflow, binding, outcome, nativeState) {
  assert(
    /^[1-9][0-9]*$/u.test(pr) &&
      [lockOid, workflow, binding, outcome].every((value) => oid.test(value)),
    "Invalid recovery authority",
  );
  for (const key of [
    "GIT_DIR",
    "GIT_COMMON_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_ATTR_SOURCE",
  ]) {
    assert(!process.env[key], `Recovery refuses inherited ${key}`);
  }
  const canonical = fs.realpathSync(root);
  // The native owner resolves a supported .worktrees parent alias and validates
  // its registration/backlink. Preserve that physical selection across entry.
  const selected = JSON.parse(nativeState);
  const cwd = selected.path;
  assert(
    process.cwd() === canonical &&
      selected.present &&
      !selected.failedTemplateClone &&
      typeof cwd === "string" &&
      fs.realpathSync(cwd) === cwd &&
      fs.realpathSync(path.join(canonical, ".worktrees", `pr-${pr}`)) === cwd &&
      selected.identity === `${stat(cwd)?.dev}:${stat(cwd)?.ino}`,
    "Recovery checkout differs",
  );
  const env = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" };
  const binary = process.env.OPENCLAW_PR_GIT || process.env.GIT_EXEC || "git";
  const git = (args, input, overrides = {}, maxBuffer = MAX_PLAN_BYTES) =>
    execFileSync(
      binary,
      [
        "--no-lazy-fetch",
        "-C",
        cwd,
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.untrackedCache=false",
        ...args,
      ],
      { env: { ...env, ...overrides }, input, maxBuffer, timeout: 120_000 },
    );
  const text = (args) => decoder.decode(git(args)).trim();
  const admin = fs.realpathSync(text(["rev-parse", "--absolute-git-dir"]));
  const common = fs.realpathSync(text(["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  assert(
    common === selected.common &&
      admin === selected.admin &&
      common === path.join(canonical, ".git") &&
      path.dirname(admin) === path.join(common, "worktrees"),
    "Recovery administration differs",
  );
  assert(
    fs.realpathSync(text(["rev-parse", "--show-toplevel"])) === cwd,
    "Recovery escaped its worktree",
  );
  assert(
    readRegular(path.join(admin, "gitdir")).toString().trim() === path.join(cwd, ".git"),
    "Recovery backlink differs",
  );
  const index = path.join(admin, "index");
  assert(
    path.resolve(cwd, text(["rev-parse", "--git-path", "index"])) === index,
    "Recovery index differs",
  );
  assert(!stat(path.join(admin, "locked")) && !stat(index + ".lock"), "Worktree/index is locked");
  const state = {
    pr,
    canonical,
    cwd,
    admin,
    index,
    lockRef,
    lockOid,
    workflow,
    binding,
    outcome,
    git,
    text,
  };
  authority(state);
  return state;
}

function authority(c) {
  try {
    requireOperationOwner(c.pr, c.canonical, c.lockRef, c.lockOid);
  } catch (cause) {
    throw new Error(
      "Worktree recovery no longer holds its native PR operation lock. Re-enter through scripts/pr.",
      { cause },
    );
  }
  const direct = (ref, expected) =>
    same(
      c.text(["for-each-ref", "--format=%(objectname) %(symref)", "--", ref]),
      expected,
      `Recovery ref changed: ${ref}`,
    );
  direct(`refs/openclaw/pr-workflow-bindings/${c.pr}`, c.binding);
  direct(`refs/openclaw/pr-merge-outcomes/${c.pr}`, c.outcome);
  const outcome = JSON.parse(c.git(["show", `${c.outcome}:outcome.json`]));
  assert(
    outcome.version === 1 &&
      outcome.pr === Number(c.pr) &&
      outcome.accepted === true &&
      ["merged", "commented", "complete"].includes(outcome.phase) &&
      oid.test(outcome.head) &&
      oid.test(outcome.landed),
    "Recovery outcome is not an accepted merge",
  );
  const head = c.text(["rev-parse", "HEAD"]);
  assert(
    head === outcome.head && (outcome.localHead === undefined || outcome.localHead === head),
    "Recovery HEAD differs from accepted source",
  );
  return head;
}

function checkoutPolicy(c, entries, missing) {
  const names = Buffer.from(entries.map((entry) => entry.path + "\0").join(""));
  const attrs = c.git(
    [
      "check-attr",
      "--cached",
      "-z",
      "filter",
      "text",
      "eol",
      "ident",
      "working-tree-encoding",
      "--stdin",
    ],
    names,
  );
  const values = decoder.decode(attrs).split("\0");
  assert(
    values.pop() === "" && values.length === entries.length * 15,
    "Incomplete checkout attributes",
  );
  const selected = new Set(missing.map((entry) => entry.path));
  for (let i = 0; i < values.length; i += 3) {
    assert(
      !selected.has(values[i]) ||
        values[i + 1] !== "filter" ||
        ["unspecified", "unset"].includes(values[i + 2]),
      "Recovery refuses selected external filters",
    );
  }
  const files = [path.resolve(c.cwd, c.text(["rev-parse", "--git-path", "info/attributes"]))];
  for (const variable of ["GIT_ATTR_GLOBAL", "GIT_ATTR_SYSTEM"]) {
    files.push(c.text(["var", variable]));
  }
  const attributes = files.map((file) => ({
    path: file,
    identity: stat(file) ? identity(file, true) : null,
  }));
  const config = spawnSync(
    process.env.OPENCLAW_PR_GIT || process.env.GIT_EXEC || "git",
    [
      "-C",
      c.cwd,
      "config",
      "--null",
      "--get-regexp",
      "^(core\\.(autocrlf|eol|symlinks|filemode|ignorecase|precomposeunicode|attributesfile)|filter\\.)",
    ],
    {
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
      timeout: 10_000,
      maxBuffer: MAX_PLAN_BYTES,
    },
  );
  assert(
    !config.error && !config.signal && [0, 1].includes(config.status),
    "Cannot inspect checkout configuration",
  );
  return {
    gitVersion: c.text(["--version"]),
    attributes,
    configSha256: digest(config.stdout),
    attrsSha256: digest(attrs),
  };
}

function inventory(c, journal = "") {
  const head = authority(c);
  const listing = decoder.decode(c.git(["ls-tree", "-r", "-z", "--full-tree", head])).split("\0");
  assert(listing.pop() === "" && listing.length <= MAX_FILES, "Invalid recovery tree");
  const entries = listing.map((row) => {
    const match = /^(100644|100755|120000) blob ([a-f0-9]{40})\t([\s\S]+)$/u.exec(row);
    assert(match, "Recovery does not support gitlinks or special tree entries");
    return { path: trackedPath(match[3]), mode: match[1], oid: match[2] };
  });
  const indexed = c.git(["ls-files", "--stage", "-z"]);
  same(
    decoder.decode(indexed),
    entries.map((entry) => `${entry.mode} ${entry.oid} 0\t${entry.path}\0`).join(""),
    "Index is not the complete accepted HEAD tree",
  );
  const flags = decoder.decode(c.git(["ls-files", "-v", "-z"])).split("\0");
  assert(
    flags.pop() === "" && flags.every((row) => row.startsWith("H ")),
    "Recovery refuses hidden index entries",
  );
  const indexDiff = ["diff", "--cached", "--raw", "--no-ext-diff", "--no-textconv"];
  assert(
    !c.git([...indexDiff, "--ita-visible-in-index", head]).length &&
      !c.git([...indexDiff, "--ita-invisible-in-index", head]).length,
    "Recovery index has staged changes",
  );
  assert(!c.text(["rev-parse", "--shared-index-path"]), "Recovery requires a self-contained index");
  for (const ignored of [false, true]) {
    const args = [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      ...(ignored ? ["--ignored"] : []),
    ];
    const unknown = decoder.decode(c.git(args)).split("\0").filter(Boolean);
    assert(
      unknown.every((name) => journal && (name === journal || name.startsWith(journal + "/"))),
      "Recovery found untracked/ignored content outside its journal",
    );
  }
  const directories = new Map([[".", identity(c.cwd)]]);
  const missing = [],
    survivors = [];
  for (const entry of entries) {
    const parts = entry.path.split("/");
    let absent = false;
    for (let i = 1; i < parts.length; i++) {
      const relative = parts.slice(0, i).join("/");
      const value = stat(path.join(c.cwd, relative));
      if (!value) {
        absent = true;
        break;
      }
      assert(
        value.isDirectory() && !value.isSymbolicLink(),
        "Recovery ancestor is not a directory",
      );
      if (!directories.has(relative)) {
        directories.set(relative, identity(path.join(c.cwd, relative)));
      }
    }
    const value = absent ? undefined : stat(path.join(c.cwd, entry.path));
    if (!value) {
      missing.push(entry);
    } else {
      assert(
        (entry.mode === "120000" && value.isSymbolicLink()) ||
          (entry.mode !== "120000" && value.isFile()),
        "Tracked entry kind differs",
      );
      survivors.push({ ...entry, identity: identity(path.join(c.cwd, entry.path), true) });
    }
  }
  const status = decoder
    .decode(c.git(["status", "--porcelain=v1", "-z", "--untracked-files=no"]))
    .split("\0")
    .filter(Boolean);
  same(
    status,
    missing.map((entry) => ` D ${entry.path}`),
    "Recovery requires only unstaged deletions",
  );
  const sizes = decoder
    .decode(
      c.git(
        ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"],
        Buffer.from(missing.map((entry) => entry.oid + "\n").join("")),
      ),
    )
    .trim()
    .split("\n")
    .filter(Boolean);
  assert(sizes.length === missing.length, "Missing recovery objects");
  let bytes = 0;
  const sized = missing.map((entry, index) => {
    const match = /^([a-f0-9]{40}) blob ([0-9]+)$/u.exec(sizes[index]);
    assert(match && match[1] === entry.oid, "Recovery object is not resident");
    const size = Number(match[2]);
    bytes += size;
    assert(
      Number.isSafeInteger(size) && bytes <= MAX_BYTES,
      "Recovery source exceeds its byte bound",
    );
    return Object.assign({}, entry, { bytes: size });
  });
  return {
    head,
    headRef: c.text(["symbolic-ref", "HEAD"]),
    tree: c.text(["rev-parse", `${head}^{tree}`]),
    root: identity(c.cwd),
    gitfile: identity(path.join(c.cwd, ".git"), true),
    admin: identity(c.admin),
    indexSha256: digest(readRegular(c.index)),
    entriesSha256: digest(indexed),
    directories: Object.fromEntries(directories),
    missing: sized,
    survivors,
    policy: checkoutPolicy(c, entries, sized),
  };
}

function holders(c) {
  const scan = spawnSync("lsof", ["-nP", "-Fpcfn0"], {
    timeout: 30_000,
    maxBuffer: MAX_PLAN_BYTES,
  });
  assert(
    !scan.error && !scan.signal && scan.status === 0 && !scan.stderr.length,
    "Recovery holder inspection incomplete",
  );
  const own = String(process.pid);
  let pid = "";
  for (const field of decoder.decode(scan.stdout).split("\0")) {
    const record = field.replace(/^\n/u, "");
    if (record.startsWith("p")) {
      pid = record.slice(1);
    }
    if (!record.startsWith("n")) {
      continue;
    }
    const name = record.slice(1);
    // This process reads from the native worktree; no other process may retain it.
    assert(
      pid === own ||
        ![c.cwd, c.admin].some((base) => name === base || name.startsWith(base + path.sep)),
      `Recovery worktree has holder PID ${pid}`,
    );
  }
}

function capacity(directory, bytes, purpose) {
  const value = fs.statfsSync(directory, { bigint: true });
  assert(
    value.bavail * value.bsize >= BigInt(bytes),
    `Insufficient capacity for recovery ${purpose}`,
  );
}

function publicationBudget(c, entries, reserve) {
  const block = Number(fs.statfsSync(c.cwd, { bigint: true }).bsize);
  assert(Number.isSafeInteger(block) && block > 0, "Invalid recovery allocation unit");
  const directories = new Set();
  let bytes = reserve;
  for (const entry of entries) {
    // Reserve one metadata block per leaf in addition to rounded content;
    // symlinks and empty files still need an inode/directory entry.
    bytes += Math.ceil(Number(entry.identity.bytes) / block) * block + block;
    const parts = entry.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const name = parts.slice(0, i).join("/");
      if (!stat(path.join(c.cwd, name))) {
        directories.add(name);
      }
    }
  }
  return bytes + directories.size * block;
}

async function createPlan(c, output) {
  assert(
    !stat(path.join(c.cwd, ".local")),
    "Recovery planning requires the interrupted checkout without artifacts",
  );
  holders(c);
  const snapshot = inventory(c);
  assert(snapshot.missing.length > 0, "No missing tracked files to recover");
  const inputBytes = snapshot.missing.reduce((sum, entry) => sum + entry.bytes, 0);
  const materializedLimit = inputBytes * 4 + snapshot.missing.length * 4096;
  assert(materializedLimit <= MAX_BYTES, "Recovery staging exceeds its byte bound");
  assert(
    path.isAbsolute(output) &&
      !output.startsWith(c.canonical + path.sep) &&
      !output.startsWith(c.cwd + path.sep) &&
      !output.split(path.sep).some((part) => protectedOutputComponents.has(part.toLowerCase())),
    "Plan output must be outside protected worktree/state paths",
  );
  assert(
    fs.realpathSync(path.dirname(output)) === path.dirname(output),
    "Plan parent is not physical",
  );
  assert(!stat(output), "Plan output already exists");
  // Stage and destination can be on different filesystems. Before staging,
  // charge its upper bound only to its own volume; after conversion, charge
  // the actual remaining publication to the destination's current free space.
  capacity(
    path.dirname(output),
    materializedLimit + Number(stat(c.index).size) + RESERVE_BYTES,
    "staging",
  );
  capacity(c.cwd, RESERVE_BYTES, "destination journal");
  await requireNative();
  // Materialize before sealing: the operator approves actual checkout bytes,
  // including EOL/encoding conversions, rather than a mutable stage manifest.
  const staging = output + ".files";
  fs.mkdirSync(staging, { mode: 0o700 });
  const stageRoot = await openRoot(staging);
  await stageRoot.create("index", readRegular(c.index), {
    private: true,
    durable: "file",
    atomic: true,
  });
  await stageRoot.mkdir("files", { private: true });
  const files = path.join(staging, "files");
  c.git(
    ["-c", "checkout.workers=1", "checkout-index", `--prefix=${files}/`, "-z", "--stdin"],
    Buffer.from(snapshot.missing.map((entry) => entry.path + "\0").join("")),
    { GIT_INDEX_FILE: path.join(staging, "index") },
  );
  let materializedBytes = 0;
  const staged = snapshot.missing.map((entry) => {
    const value = identity(path.join(files, entry.path), true);
    assert(
      (entry.mode === "120000" && value.kind === "link") ||
        (entry.mode !== "120000" && value.kind === "file"),
      "Staged entry kind differs",
    );
    if (value.kind === "file") {
      assert(
        Boolean(Number(value.mode) & 0o100) === (entry.mode === "100755"),
        "Staged executable mode differs",
      );
    }
    materializedBytes += Number(value.bytes);
    assert(materializedBytes <= materializedLimit, "Materialized recovery exceeds its bound");
    return { path: entry.path, identity: value };
  });
  capacity(c.cwd, publicationBudget(c, staged, RESERVE_BYTES), "destination publication");
  capacity(path.dirname(output), RESERVE_BYTES, "plan output");
  same(inventory(c), snapshot, "Recovery source changed during staging");
  const plan = {
    version: 1,
    purpose: "restore-missing-tracked-entries",
    pr: Number(c.pr),
    root: c.canonical,
    worktree: c.cwd,
    workflow: c.workflow,
    binding: c.binding,
    outcome: c.outcome,
    snapshot,
    staging: { path: staging, identity: identity(staging), files: staged },
    limits: { entries: snapshot.missing.length, bytes: materializedLimit, reserve: RESERVE_BYTES },
  };
  const bytes = encode(plan);
  assert(bytes.length <= MAX_PLAN_BYTES, "Recovery plan exceeds its bound");
  const fd = fs.openSync(output, "wx", 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  console.log(
    JSON.stringify({
      status: "planned",
      path: output,
      sha256: digest(bytes),
      missing: snapshot.missing.length,
      inputBytes,
      maximumMaterializedBytes: materializedLimit,
    }),
  );
}

function requireCompatibleWorkflow(c, planned) {
  assert(oid.test(planned), "Invalid recovery workflow");
  if (planned === c.workflow) {
    return;
  }
  for (const revision of [planned, c.workflow]) {
    same(c.text(["cat-file", "-t", revision]), "commit", "Recovery workflow is not a commit");
  }
  c.git(["merge-base", "--is-ancestor", planned, c.workflow]);
  const inputs = (revision) => {
    const componentInventory = c
      .text(["show", `${revision}:scripts/pr-lib/wrapper-components.txt`])
      .split("\n");
    assert(
      componentInventory.every(
        (name) =>
          name &&
          !name.startsWith("/") &&
          !name.split("/").some((part) => !part || part === "." || part === ".."),
      ),
      "Invalid recovery workflow inventory",
    );
    const wrapper = c.git([
      "ls-tree",
      "-r",
      "-z",
      "--full-tree",
      revision,
      "--",
      "scripts/pr",
      "scripts/pr-lib",
      ...componentInventory,
    ]);
    const rows = decoder
      .decode(c.git(["ls-tree", "-r", "-z", "--full-tree", revision, "--"]))
      .split("\0");
    assert(rows.pop() === "", "Invalid recovery workflow tree");
    const audit = JSON.parse(c.git(["show", `${revision}:scripts/pr-lib/dependency-inputs.json`]));
    const dependencies = projectDependencyInputs(rows, audit, (blob, maxBuffer) =>
      c.git(["cat-file", "blob", blob], undefined, {}, maxBuffer),
    );
    return { wrapper, rows, dependencies };
  };
  const before = inputs(planned);
  const after = inputs(c.workflow);
  // Main may advance while a sealed recovery is interrupted. Keep its original
  // plan and receipts only when current authenticated code has identical inputs.
  same(before.wrapper, after.wrapper, "Recovery workflow code changed since planning");
  same(
    before.dependencies,
    after.dependencies,
    "Recovery workflow dependencies changed since planning",
  );
  if (
    before.dependencies.hasDist ||
    before.dependencies.inputs.some((row) => row.startsWith("120000 "))
  ) {
    // A selected symlink can read outside the selected paths. Match the cache's
    // conservative tree boundary instead of assuming unchanged link text is enough.
    same(before.rows, after.rows, "Recovery workflow indirect inputs changed since planning");
  }
}

function validatePlan(c, plan, bytes, expected) {
  assert(
    seal.test(expected) && digest(bytes) === expected && bytes.length <= MAX_PLAN_BYTES,
    "Recovery plan seal differs",
  );
  assert(
    plan.version === 1 &&
      plan.purpose === "restore-missing-tracked-entries" &&
      plan.pr === Number(c.pr) &&
      plan.root === c.canonical &&
      plan.worktree === c.cwd &&
      plan.binding === c.binding &&
      plan.outcome === c.outcome &&
      plan.snapshot.missing.length > 0 &&
      plan.snapshot.missing.length <= MAX_FILES &&
      plan.limits.entries === plan.snapshot.missing.length &&
      plan.limits.bytes > 0 &&
      plan.limits.bytes <= MAX_BYTES &&
      plan.limits.reserve === RESERVE_BYTES,
    "Invalid recovery plan",
  );
  requireCompatibleWorkflow(c, plan.workflow);
  for (const entry of plan.snapshot.missing) {
    trackedPath(entry.path);
  }
}

async function requireNative() {
  configureFsSafeNative({ mode: "require" });
  assert(
    (await getFsSafeNativeStatus({ probe: true })).loaded,
    "Native recovery filesystem operations unavailable",
  );
}

async function applyPlan(c, planPath, expected) {
  const bytes = readRegular(planPath);
  const plan = JSON.parse(bytes);
  validatePlan(c, plan, bytes, expected);
  await requireNative();
  const root = await openRoot(c.cwd);
  const relative = `.local/worktree-recovery.${expected}`;
  const directory = path.join(c.cwd, relative);
  const receiptsFile = path.join(directory, "published.jsonl");
  const original = plan.snapshot;
  const completed = new Map();
  assert(plan.staging.path === planPath + ".files", "Recovery staging path differs");
  same(identity(plan.staging.path), plan.staging.identity, "Recovery staging root changed");
  const stage = path.join(plan.staging.path, "files");
  const staged = plan.staging.files;
  same(
    staged.map((entry) => entry.path),
    original.missing.map((entry) => entry.path),
    "Recovery staged paths differ",
  );
  for (const entry of staged) {
    same(identity(path.join(stage, entry.path), true), entry.identity, "Recovery stage changed");
  }
  holders(c);
  if (!stat(directory)) {
    same(inventory(c), original, "Recovery checkout changed since planning");
    capacity(c.cwd, publicationBudget(c, staged, plan.limits.reserve), "destination publication");
    await root.mkdir(relative, { private: true });
    await root.create(`${relative}/plan.json`, bytes, {
      private: true,
      durable: "file",
      atomic: true,
    });
    await root.create(`${relative}/published.jsonl`, "", {
      private: true,
      durable: "file",
      atomic: true,
    });
  }
  same(readRegular(path.join(directory, "plan.json")), bytes, "Recovery journal plan differs");
  const log = readRegular(receiptsFile).toString();
  assert(!log || log.endsWith("\n"), "Torn recovery publication receipt");
  for (const line of log.split("\n").filter(Boolean)) {
    const receipt = JSON.parse(line);
    assert(
      !completed.has(receipt.path) && original.missing[completed.size]?.path === receipt.path,
      "Recovery receipt order differs",
    );
    const expectedEntry = staged[completed.size].identity;
    assert(
      receipt.identity.sha256 === expectedEntry.sha256 &&
        receipt.identity.kind === expectedEntry.kind &&
        receipt.identity.mode === expectedEntry.mode,
      "Recovery receipt content differs from the sealed stage",
    );
    completed.set(receipt.path, receipt.identity);
  }
  const checkpoint = () => {
    const current = inventory(c, relative);
    for (const key of [
      "head",
      "headRef",
      "tree",
      "root",
      "gitfile",
      "admin",
      "indexSha256",
      "entriesSha256",
      "policy",
    ]) {
      same(current[key], original[key], "Recovery " + key + " changed");
    }
    for (const [name, value] of Object.entries(original.directories)) {
      same(current.directories[name], value, "Recovery ancestor changed");
    }
    const survivors = new Map(current.survivors.map((entry) => [entry.path, entry.identity]));
    for (const entry of original.survivors) {
      same(survivors.get(entry.path), entry.identity, "Recovery survivor changed");
    }
    for (const entry of original.missing) {
      if (completed.has(entry.path)) {
        same(
          survivors.get(entry.path),
          completed.get(entry.path),
          "Published recovery entry changed",
        );
      } else {
        assert(!survivors.has(entry.path), "Unreceipted recovery destination appeared");
      }
    }
  };
  checkpoint();
  const remaining = staged.filter((entry) => !completed.has(entry.path));
  capacity(c.cwd, publicationBudget(c, remaining, plan.limits.reserve), "destination publication");
  // The native PR owner is a loose direct ref while held. Check its exact bytes
  // before every copy, without hashing the entire survivor tree per entry.
  const leasePath = path.resolve(c.cwd, c.text(["rev-parse", "--git-path", c.lockRef]));
  const leaseIdentity = identity(leasePath, true);
  same(readRegular(leasePath).toString().trim(), c.lockOid, "Recovery lease differs");
  const indexMetadata = metadata(c.index);
  const headMetadata = metadata(path.join(c.admin, "HEAD"));
  const journalFd = fs.openSync(
    receiptsFile,
    fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW,
  );
  const journalIdentity = fs.fstatSync(journalFd, { bigint: true });
  assert(journalIdentity.isFile() && journalIdentity.nlink === 1n, "Invalid recovery receipt file");
  const expires = Date.now() + 30 * 60 * 1000;
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(
    () => deadline.abort(new Error("Recovery deadline exceeded")),
    30 * 60 * 1000,
  );
  let expectedLog = log;
  try {
    for (const entry of staged) {
      if (completed.has(entry.path)) {
        continue;
      }
      const source = path.join(stage, entry.path);
      same(identity(source, true), entry.identity, "Recovery stage changed before publication");
      const sourceMetadata = metadata(source);
      const assertCurrent = () => {
        assert(Date.now() < expires, "Recovery deadline exceeded");
        same(identity(leasePath, true), leaseIdentity, "Recovery lease changed");
        same(identity(c.cwd), original.root, "Recovery root changed");
        same(metadata(c.index), indexMetadata, "Recovery index changed");
        same(metadata(path.join(c.admin, "HEAD")), headMetadata, "Recovery HEAD changed");
        same(metadata(source), sourceMetadata, "Recovery source changed");
      };
      assertCurrent();
      let publication;
      await root.copyIn(entry.path, source, {
        overwrite: false,
        sourceSymlinks: "copy-link",
        preserveSourceMode: true,
        durable: true,
        mutationSymlinks: "reject",
        maxBytes: Number(entry.identity.bytes),
        assertBeforeMutation: assertCurrent,
        signal: deadline.signal,
        onDestinationPublished(receipt) {
          // fs-safe reports exclusive name publication before its final chmod.
          // The durable receipt below belongs to the completed copy instead.
          publication = { dev: String(receipt.dev), ino: String(receipt.ino) };
        },
      });
      const published = identity(path.join(c.cwd, entry.path), true);
      assert(
        publication &&
          published.dev === publication.dev &&
          published.ino === publication.ino &&
          published.sha256 === entry.identity.sha256 &&
          published.kind === entry.identity.kind &&
          published.mode === entry.identity.mode,
        "Recovery publication differs",
      );
      const currentJournal = stat(receiptsFile);
      assert(
        currentJournal?.dev === journalIdentity.dev &&
          currentJournal.ino === journalIdentity.ino &&
          currentJournal.nlink === 1n,
        "Recovery receipt file replaced",
      );
      const line = encode({ path: entry.path, identity: published });
      fs.writeFileSync(journalFd, line);
      fs.fsyncSync(journalFd);
      expectedLog += line.toString();
      completed.set(entry.path, published);
      if (completed.size % 256 === 0) {
        console.log(
          JSON.stringify({ status: "restoring", completed: completed.size, total: staged.length }),
        );
      }
    }
  } finally {
    clearTimeout(deadlineTimer);
    fs.closeSync(journalFd);
  }
  same(
    readRegular(receiptsFile).toString(),
    expectedLog,
    "Recovery receipts changed during publication",
  );
  checkpoint();
  assert(
    !c.git(["status", "--porcelain=v1", "--untracked-files=no"]).length,
    "Recovery did not restore a clean tracked tree",
  );
  console.log(
    JSON.stringify({
      status: "restored",
      head: original.head,
      files: completed.size,
      journal: relative,
      next: `scripts/pr gc --pr ${c.pr}`,
    }),
  );
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  try {
    const [
      mode,
      pr,
      selected,
      expected,
      repository,
      lockRef,
      lockOid,
      workflow,
      binding,
      outcome,
      nativeState,
    ] = process.argv.slice(2);
    assert(
      process.argv.length === 13 && ["plan", "apply"].includes(mode),
      "Invalid recovery arguments",
    );
    const c = context(pr, repository, lockRef, lockOid, workflow, binding, outcome, nativeState);
    if (mode === "plan") {
      await createPlan(c, selected);
    } else {
      await applyPlan(c, selected, expected);
    }
  } catch (error) {
    console.error(`PR worktree recovery refused: ${error.message}`);
    process.exitCode = 1;
  }
}
