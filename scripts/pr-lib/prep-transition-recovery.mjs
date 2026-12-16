import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { prepTransitionAuthority } from "./baseline-refresh.mjs";
import {
  readRegular,
  requireOperationOwner,
  verifyPreparationEvidence,
} from "./preparation-state.mjs";
import { transitionTree, worktreeEntry } from "./review-transition-state.mjs";

const oid = /^[a-f0-9]{40}$/u;
const seal = /^[a-f0-9]{64}$/u;
const empty = "100644 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const maxBytes = 64 * 1024 * 1024;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const stat = (path) => fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
const git = (args, options) =>
  execFileSync(process.env.OPENCLAW_PR_GIT || process.env.GIT_EXEC || "git", args, {
    maxBuffer: maxBytes + 128 * 1024,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
    ...options,
  });
const text = (...args) => git(args).toString("utf8").trimEnd();

function fields(value, keys) {
  return (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function readPlan(plan, pr, binding) {
  if (
    !fields(plan, [
      "version",
      "pr",
      "binding",
      "head",
      "headRef",
      "journalSha256",
      "indexSha256",
      "entries",
      "reason",
    ]) ||
    plan.version !== 2 ||
    !Number.isSafeInteger(plan.pr) ||
    String(plan.pr) !== pr ||
    !oid.test(binding) ||
    binding !== plan.binding ||
    !oid.test(plan.head) ||
    plan.headRef !== "refs/heads/pr-" + pr + "-prep" ||
    !seal.test(plan.journalSha256) ||
    !seal.test(plan.indexSha256) ||
    typeof plan.reason !== "string" ||
    !plan.reason.trim() ||
    !Array.isArray(plan.entries) ||
    !plan.entries.length ||
    plan.entries.length > 1024
  ) {
    throw new Error("Invalid preparation recovery selection.");
  }
  const seen = new Set();
  let pathBytes = 0;
  for (const entry of plan.entries) {
    if (
      !fields(entry, ["path", "workingEntry"]) ||
      typeof entry.path !== "string" ||
      /[\\\p{Cc}]/u.test(entry.path) ||
      entry.path
        .split("/")
        .some((part) => !part || [".", "..", ".local", ".git"].includes(part.toLowerCase())) ||
      !(entry.workingEntry === null || entry.workingEntry === empty)
    ) {
      throw new Error("Select only a missing or empty regular preparation file.");
    }
    const key = entry.path.normalize("NFD").toLowerCase();
    if (seen.has(key)) {
      throw new Error("Duplicate or aliased recovery path.");
    }
    seen.add(key);
    pathBytes += Buffer.byteLength(entry.path) + 1;
  }
  if (pathBytes > 128 * 1024) {
    throw new Error("Selected recovery paths exceed the argument budget.");
  }
}

function requireDirectory(path) {
  if (!stat(path)?.isDirectory()) {
    throw new Error("Missing or redirected recovery directory: " + path);
  }
}

function ancestors(path) {
  const names = ["."];
  for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) {
    names.push(parent);
  }
  return names;
}

function directoryId(path) {
  const s = stat(path);
  if (!s?.isDirectory()) {
    throw new Error("Missing or redirected recovery directory: " + path);
  }
  return s.dev + ":" + s.ino;
}

function emptyFileId(path) {
  const s = stat(path);
  if (!s?.isFile() || s.size !== 0n || (s.mode & 0o100n) !== 0n) {
    throw new Error("Selected empty file was replaced or edited: " + path);
  }
  return s.dev + ":" + s.ino + ":" + s.mode.toString(8);
}

function readEntry(path) {
  for (let p = dirname(path); p !== "."; p = dirname(p)) {
    requireDirectory(p);
  }
  const s = stat(path);
  if (!s) {
    return null;
  }
  if (!s.isFile()) {
    throw new Error("Expected a regular recovery file: " + path);
  }
  return worktreeEntry(path);
}

function stamp(path, directoryIdentity) {
  const s = stat(path);
  return (
    s &&
    (directoryIdentity
      ? [s.dev, s.ino, s.mode]
      : [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs]
    ).join("/")
  );
}

function checkStamps(paths, directoryIdentity = false) {
  const stamps = [...new Set(paths)].map((path) => [path, stamp(path, directoryIdentity)]);
  return () => {
    for (const [path, expected] of stamps) {
      if (stamp(path, directoryIdentity) !== expected) {
        throw new Error("Preparation recovery custody changed: " + path);
      }
    }
  };
}

// Check sizes before requesting binary data, including repeated blobs in the disk budget.
function targetBlobs(rows) {
  const ids = [...new Set(rows.map((row) => row.target.slice(7)))];
  const input = ids.join("\n") + "\n";
  const sizes = new Map();
  const headers = git(["cat-file", "--batch-check"], { input })
    .toString("ascii")
    .trimEnd()
    .split("\n");
  for (const [i, id] of ids.entries()) {
    const [actual, type, size] = headers[i].split(" ");
    if (actual !== id || type !== "blob" || !/^(?:0|[1-9]\d*)$/u.test(size)) {
      throw new Error("Missing or invalid target blob.");
    }
    sizes.set(id, Number(size));
  }
  if (rows.reduce((n, row) => n + sizes.get(row.target.slice(7)), 0) > maxBytes) {
    throw new Error("Preparation recovery exceeds the 64 MiB target budget.");
  }
  const batch = git(["cat-file", "--batch"], { input });
  const blobs = new Map();
  let offset = 0;
  for (const [i, id] of ids.entries()) {
    const header = Buffer.from(headers[i] + "\n");
    if (!batch.subarray(offset, offset + header.length).equals(header)) {
      throw new Error("Invalid target blob header.");
    }
    offset += header.length;
    const end = offset + sizes.get(id);
    const blob = batch.subarray(offset, end);
    if (
      batch[end] !== 10 ||
      createHash("sha1")
        .update("blob " + blob.length + "\0")
        .update(blob)
        .digest("hex") !== id
    ) {
      throw new Error("Preparation target bytes differ from the journaled tree.");
    }
    blobs.set(id, blob);
    offset = end + 1;
  }
  if (offset !== batch.length) {
    throw new Error("Unexpected trailing target bytes.");
  }
  return blobs;
}

function exactNames(dir, expected) {
  requireDirectory(dir);
  if (JSON.stringify(fs.readdirSync(dir).toSorted()) !== JSON.stringify(expected.toSorted())) {
    throw new Error("Unexpected preparation recovery backup inventory: " + dir);
  }
}

function refuseIgnored(paths, gitOptions = [], cwd = ".") {
  const ignored = git(
    [
      ...gitOptions,
      "--literal-pathspecs",
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "-z",
      "--",
      ...paths,
    ],
    { cwd },
  );
  if (ignored.length) {
    throw new Error(
      "Selected ignored file would block preparation replay: " +
        ignored.toString("utf8").split("\0", 1)[0],
    );
  }
}

function nulPaths(bytes) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    .decode(bytes)
    .split("\0")
    .filter(Boolean);
}

function checkRestoredIgnoreRules(rows, pr, transition, admin) {
  const excludes = text("config", "--path", "--default=", "--get", "core.excludesFile");
  const excludesPath =
    excludes && (fs.existsSync(excludes) ? fs.realpathSync(excludes) : resolve(excludes));
  const restoredExcludes = rows.find(({ path }) => resolve(path) === excludesPath);
  const rules = rows.filter(
    (row) => row === restoredExcludes || basename(row.path).toLowerCase() === ".gitignore",
  );
  if (!rules.length) {
    return;
  }
  const paths = rows.map(({ path }) => path);
  const indexed = new Set(
    nulPaths(git(["--literal-pathspecs", "ls-files", "--cached", "-z", "--", ...paths])),
  );
  // Ordinary replay also sees unselected additions already installed by the interrupted restore.
  const untracked = execFileSync(
    "/bin/bash",
    [
      "-eo",
      "pipefail",
      "-c",
      'source "$1"; shift; list_untracked_transition_paths "$@"',
      "prep-ignore",
      fileURLToPath(new URL("./worktree.sh", import.meta.url)),
      pr,
      transition.source,
      transition.target,
    ],
    {
      maxBuffer: maxBytes,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
    },
  );
  const candidates = new Set([
    ...nulPaths(untracked),
    ...paths.filter((path) => !indexed.has(path)),
  ]);
  if (!candidates.size) {
    return;
  }
  const parents = new Set([...candidates, ...rules.map(({ path }) => path)].flatMap(ancestors));
  for (const parent of parents) {
    requireDirectory(parent);
  }
  const blobs = targetBlobs(rules);
  // Only ancestor rules and restored rule bytes are needed. The live checkout
  // and index supplied the candidate names before the preview was created.
  const preview = fs.mkdtempSync(resolve(".local", "prep-ignore-"));
  try {
    for (const parent of parents) {
      fs.mkdirSync(join(preview, parent), { recursive: true });
      const path = join(parent, ".gitignore");
      if (stat(path)?.isFile()) {
        fs.copyFileSync(path, join(preview, path));
      }
    }
    for (const { path, target } of rules) {
      fs.writeFileSync(join(preview, path), blobs.get(target.slice(7)));
    }
    const options = [
      "--git-dir=" + admin,
      "--work-tree=" + preview,
      "-c",
      "core.untrackedCache=false",
      "-c",
      "core.fsmonitor=false",
    ];
    if (excludes) {
      options.push(
        "-c",
        "core.excludesFile=" +
          (restoredExcludes ? join(preview, restoredExcludes.path) : resolve(excludes)),
      );
    }
    // The native ls-files query above enumerated descendants and excluded tracked
    // leaves. Ask Git about those concrete names under the resulting rules.
    let ignored;
    try {
      ignored = git([...options, "check-ignore", "--no-index", "-z", "--stdin"], {
        cwd: preview,
        input: [...candidates].map((path) => "./" + path + "\0").join(""),
      });
    } catch (error) {
      if (error.status === 1 && !error.stderr?.length) {
        return;
      }
      throw error;
    }
    throw new Error(
      "Ignored file would block preparation replay: " + nulPaths(ignored)[0].slice(2),
    );
  } finally {
    fs.rmSync(preview, { recursive: true });
  }
}

export function recoverPreparationFiles(
  plan,
  bytes,
  planSha,
  pr,
  root,
  lockRef,
  lockOid,
  workflow,
  binding,
) {
  readPlan(plan, pr, binding);
  const branch = "pr-" + pr + "-prep";
  const common = fs.realpathSync(join(root, ".git"));
  const cwd = fs.realpathSync(".");
  const admin = text("rev-parse", "--absolute-git-dir");
  const indexPath = resolve(text("rev-parse", "--git-path", "index"));
  if (
    !oid.test(workflow) ||
    cwd !== fs.realpathSync(join(root, ".worktrees", "pr-" + pr)) ||
    cwd !== fs.realpathSync(text("rev-parse", "--show-toplevel")) ||
    common !== fs.realpathSync(text("rev-parse", "--git-common-dir")) ||
    indexPath !== join(admin, "index")
  ) {
    throw new Error("Preparation recovery checkout differs.");
  }
  requireDirectory(".local");
  const checkoutGuard = checkStamps([".", ".local", admin, common], true);
  const bindingRef = "refs/openclaw/pr-workflow-bindings/" + pr;
  function checkRefs() {
    requireOperationOwner(pr, root, lockRef, lockOid);
    const refs = text(
      "for-each-ref",
      "--format=%(refname) %(objectname) %(symref)",
      "--",
      plan.headRef,
      bindingRef,
    )
      .split("\n")
      .map((line) => line.trimEnd());
    if (
      text("symbolic-ref", "--no-recurse", "HEAD") !== plan.headRef ||
      !refs.includes(plan.headRef + " " + plan.head) ||
      !refs.includes(bindingRef + " " + binding)
    ) {
      throw new Error("Preparation recovery branch or workflow binding changed.");
    }
  }
  // Under the native mutex, keep the exact Git observation current cheaply between
  // file replacements. Other ref backends use Git's observation directly.
  const filesBackend = text("rev-parse", "--show-ref-format") === "files";
  const refGuard = filesBackend
    ? checkStamps([
        join(admin, "HEAD"),
        join(common, "packed-refs"),
        ...[plan.headRef, lockRef, bindingRef].map((ref) => join(common, ref)),
      ])
    : checkRefs;
  checkRefs();
  const journalPath = ".local/review-transition.json";
  const identityGuard = checkStamps([indexPath, journalPath, ".git"]);
  const journal = readRegular(journalPath);
  const index = readRegular(indexPath);
  const transition = JSON.parse(journal);
  if (
    sha(journal) !== plan.journalSha256 ||
    sha(index) !== plan.indexSha256 ||
    ![transition.source, transition.target].every((id) => typeof id === "string" && oid.test(id)) ||
    ![transition.source, transition.target].includes(plan.head)
  ) {
    throw new Error("Selected preparation journal or index differs.");
  }
  const authority = prepTransitionAuthority(
    plan.pr,
    transition.source,
    transition.target,
    branch,
    workflow,
  );
  const evidenceGuard = checkStamps([
    ...Object.keys(authority.files),
    ...Object.keys(authority.directories),
  ]);
  verifyPreparationEvidence(authority.files, authority.directories);
  function checkCustody() {
    checkoutGuard();
    refGuard();
    identityGuard();
    evidenceGuard();
  }
  checkCustody();
  const selected = plan.entries.map((entry) => entry.path);
  // Replay refuses ignored, untracked files at transition paths before it updates the index.
  refuseIgnored(selected);
  const from = transitionTree(transition.source, selected);
  const to = transitionTree(transition.target, selected);
  const rows = plan.entries.map(({ path, workingEntry }, i) => {
    const source = from.get(path) ?? null;
    const target = to.get(path);
    if (
      !target?.startsWith("100644 ") ||
      (source !== null && !/^100(?:644|755) /u.test(source)) ||
      source === target ||
      source === workingEntry ||
      target === workingEntry
    ) {
      throw new Error(
        "Selected preimage is ordinary or outside the journaled regular-file delta: " + path,
      );
    }
    return { path, workingEntry, target, name: String(i), ancestors: ancestors(path) };
  });
  const dir = join(".local", "review-transition-recovery." + planSha);
  const retained = { "plan.json": bytes, "journal.before": journal, "index.before": index };
  const original = (row) => row.workingEntry !== null;
  const stagedName = (row) => (original(row) ? row.name : row.name + ".ready");
  const parents = [...new Set(rows.flatMap((row) => row.ancestors))].toSorted();
  checkRestoredIgnoreRules(rows, pr, transition, admin);
  const emptyPaths = rows.filter(original).map((row) => row.path);
  function checkParents(row, manifest) {
    for (const path of row.ancestors) {
      if (directoryId(path) !== manifest.directories[path]) {
        throw new Error("Selected preparation directory changed: " + path);
      }
    }
  }
  function checkPreimage(row, manifest) {
    checkParents(row, manifest);
    if (
      readEntry(row.path) !== row.workingEntry ||
      (original(row) && emptyFileId(row.path) !== manifest.emptyFiles[row.path])
    ) {
      throw new Error("Selected preimage differs: " + row.path);
    }
  }
  if (!stat(dir)) {
    const manifest = {
      planSha256: planSha,
      workflow,
      directories: Object.fromEntries(parents.map((path) => [path, directoryId(path)])),
      emptyFiles: Object.fromEntries(emptyPaths.map((path) => [path, emptyFileId(path)])),
    };
    for (const row of rows) {
      checkPreimage(row, manifest);
    }
    const blobs = targetBlobs(rows);
    checkCustody();
    // A prefix of this private staging directory is never accepted as a backup.
    const pending = fs.mkdtempSync(dir + ".pending-");
    fs.mkdirSync(join(pending, "before"), { mode: 0o700 });
    fs.mkdirSync(join(pending, "target"), { mode: 0o700 });
    for (const [name, data] of Object.entries(retained)) {
      fs.writeFileSync(join(pending, name), data, { flag: "wx", mode: 0o600 });
    }
    const metadata = Buffer.from(JSON.stringify(manifest) + "\n");
    fs.writeFileSync(join(pending, "manifest." + sha(metadata) + ".json"), metadata, {
      flag: "wx",
      mode: 0o600,
    });
    for (const row of rows) {
      if (original(row)) {
        // A later edit through a live hard link must never change the saved bytes.
        fs.writeFileSync(join(pending, "before", row.name), "", { flag: "wx", mode: 0o600 });
      }
      fs.writeFileSync(join(pending, "target", stagedName(row)), blobs.get(row.target.slice(7)), {
        flag: "wx",
        mode: 0o644,
      });
    }
    for (const row of rows) {
      checkPreimage(row, manifest);
    }
    checkCustody();
    fs.renameSync(pending, dir);
  }
  requireDirectory(dir);
  const metadataName = fs
    .readdirSync(dir)
    .find((name) => /^manifest\.[a-f0-9]{64}\.json$/u.test(name));
  if (!metadataName) {
    throw new Error("Missing preparation recovery manifest.");
  }
  exactNames(dir, [...Object.keys(retained), metadataName, "before", "target"]);
  const beforeDir = join(dir, "before");
  const targetDir = join(dir, "target");
  exactNames(
    beforeDir,
    rows.filter(original).map((row) => row.name),
  );
  requireDirectory(targetDir);
  const backupDirs = checkStamps([dir, beforeDir, targetDir], true);
  const backupGuard = checkStamps(
    [...Object.keys(retained), metadataName].map((name) => join(dir, name)),
  );
  for (const [name, data] of Object.entries(retained)) {
    if (!stat(join(dir, name))?.isFile() || !readRegular(join(dir, name)).equals(data)) {
      throw new Error("Retained preparation backup differs: " + name);
    }
  }
  const metadataPath = join(dir, metadataName);
  if (!stat(metadataPath)?.isFile()) {
    throw new Error("Invalid recovery manifest file.");
  }
  const metadata = readRegular(metadataPath);
  const manifest = JSON.parse(metadata);
  if (
    metadataName !== "manifest." + sha(metadata) + ".json" ||
    !fields(manifest, ["planSha256", "workflow", "directories", "emptyFiles"]) ||
    manifest.planSha256 !== planSha ||
    !oid.test(manifest.workflow) ||
    !fields(manifest.directories, parents) ||
    !fields(manifest.emptyFiles, emptyPaths) ||
    !Object.values(manifest.emptyFiles).every(
      (id) => typeof id === "string" && /^\d+:\d+:10[0-7]{4}$/u.test(id),
    )
  ) {
    throw new Error("Retained preparation recovery manifest differs.");
  }
  git(["merge-base", "--is-ancestor", manifest.workflow, workflow]);
  function pendingRow(row) {
    checkParents(row, manifest);
    const next = join(targetDir, stagedName(row));
    const current = readEntry(row.path);
    const saved = join(beforeDir, row.name);
    if (original(row) && (stat(saved)?.nlink !== 1n || readEntry(saved) !== empty)) {
      throw new Error("Retained empty preimage differs: " + row.path);
    }
    const linking = !original(row) && stat(join(targetDir, row.name));
    if (linking) {
      const live = stat(row.path);
      if (
        current === row.target &&
        linking.isFile() &&
        live?.ino === linking.ino &&
        live.dev === linking.dev
      ) {
        return "linked";
      }
      throw new Error("Interrupted link has no matching destination: " + row.path);
    }
    if (current === row.target && !stat(next)) {
      return false;
    }
    if (current !== row.workingEntry || readEntry(next) !== row.target) {
      throw new Error("Selected preimage or replacement differs: " + row.path);
    }
    checkPreimage(row, manifest);
    return true;
  }
  const pending = rows.map((row) => ({ row, state: pendingRow(row) })).filter(({ state }) => state);
  exactNames(
    targetDir,
    pending.map(({ row, state }) => (state === "linked" ? row.name : stagedName(row))),
  );
  let replaced = 0;
  for (const { row, state } of pending) {
    backupDirs();
    backupGuard();
    checkCustody();
    if (pendingRow(row) !== state) {
      throw new Error("Replacement state changed: " + row.path);
    }
    checkCustody();
    checkParents(row, manifest);
    const next = join(targetDir, row.name);
    if (original(row)) {
      if (emptyFileId(row.path) !== manifest.emptyFiles[row.path]) {
        throw new Error("Selected empty file was replaced: " + row.path);
      }
      fs.renameSync(next, row.path);
    } else {
      if (state !== "linked") {
        // After this rename an absent destination could be a later deletion.
        // Only the matching live hard link authorizes finishing this attempt.
        fs.renameSync(join(targetDir, stagedName(row)), next);
        fs.linkSync(next, row.path);
      }
      const installed = stat(row.path);
      const staged = stat(next);
      if (
        !installed?.isFile() ||
        !staged?.isFile() ||
        installed.dev !== staged.dev ||
        installed.ino !== staged.ino
      ) {
        throw new Error("Linked recovery target changed: " + row.path);
      }
      fs.unlinkSync(next);
    }
    if (state !== "linked") {
      replaced += 1;
    }
  }
  backupDirs();
  if (rows.some(pendingRow)) {
    throw new Error("Incomplete preparation recovery.");
  }
  backupGuard();
  checkCustody();
  checkRefs();
  return {
    status: pending.length ? "repaired" : "already_repaired",
    replaced,
    selected: rows.length,
    backup: dir,
    transition: "pending",
  };
}
