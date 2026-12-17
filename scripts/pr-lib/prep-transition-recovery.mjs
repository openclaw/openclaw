import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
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
const git = (args, { env, ...options } = {}) =>
  execFileSync(process.env.OPENCLAW_PR_GIT || process.env.GIT_EXEC || "git", args, {
    maxBuffer: maxBytes + 128 * 1024,
    env: {
      ...process.env,
      GIT_NO_LAZY_FETCH: "1",
      GIT_OPTIONAL_LOCKS: "0",
      // GIT_CONFIG redirects only the config command. Inspect the stack replay uses.
      ...(args[0] === "config" && { GIT_CONFIG: undefined }),
      ...env,
    },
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

// An excludes file can point through symlinks to a leaf that recovery would create.
function ruleLocation(path) {
  try {
    return fs.realpathSync.native(path);
  } catch (error) {
    if (error.code === "ENOTDIR") {
      return null;
    }
    if (error.code !== "ENOENT") {
      throw error;
    }
  }
  const parent = ruleLocation(dirname(path));
  if (parent === null) {
    return null;
  }
  if (stat(path)?.isSymbolicLink()) {
    const link = fs.readlinkSync(path);
    return ruleLocation(isAbsolute(link) ? link : parent + "/" + link);
  }
  return join(parent, basename(path));
}

const pathDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function optionalPathMetadata(args) {
  try {
    return pathDecoder.decode(git(args));
  } catch (error) {
    if (error.status === 1 && !error.stdout?.length && !error.stderr?.length) {
      return "";
    }
    throw error;
  }
}

function includePath(raw) {
  if (!raw.startsWith("~") && !raw.startsWith("%(")) {
    return raw;
  }
  try {
    const value = git(
      ["config", "get", "--file=-", "--null", "--type=path", "--default=" + raw, "include.path"],
      { input: "", stdio: "pipe", env: { LC_ALL: "C" } },
    );
    return pathDecoder.decode(value.subarray(0, -1));
  } catch (error) {
    // The preceding --includes read already rejected unusable active includes.
    if (
      raw.startsWith("~") &&
      error.status === 128 &&
      error.stderr?.toString() === "fatal: failed to expand user dir in: '" + raw + "'\n"
    ) {
      return "";
    }
    throw error;
  }
}

function configSources(cwd, common, admin) {
  const sources = [join(common, "config"), join(admin, "config.worktree")];
  for (const variable of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"]) {
    const paths = optionalPathMetadata(["var", variable]);
    if (!paths) {
      continue;
    }
    const value = paths.slice(0, -1);
    if (variable === "GIT_CONFIG_SYSTEM" || process.env.GIT_CONFIG_GLOBAL !== undefined) {
      // Git prints a single pathname verbatim and appends a newline.
      sources.push(value);
      continue;
    }
    const listed = value.split("\n");
    const roots = [cwd, process.env.HOME, process.env.XDG_CONFIG_HOME];
    if (listed.length > 2 || (listed.length > 1 && roots.some((root) => root?.includes("\n")))) {
      throw new Error(
        "Cannot distinguish Git's default global configuration pathnames. Inspect the checkout and config home paths for newlines.",
      );
    }
    sources.push(...listed);
  }
  // Query only include path metadata. Even an empty or missing include can
  // introduce core.excludesFile when restored. Conditional declarations count too.
  const includes = optionalPathMetadata([
    "config",
    "get",
    "--includes",
    "--show-origin",
    "--null",
    "--all",
    "--regexp",
    "^(include\\.path|includeif\\..*\\.path)$",
  ]).split("\0");
  for (let i = 0; i + 1 < includes.length; i += 2) {
    const origin = includes[i];
    const path = includePath(includes[i + 1]);
    if (isAbsolute(path)) {
      sources.push(path);
    } else if (origin.startsWith("file:") && path) {
      // Git resolves relative includes from their declaring file.
      sources.push(dirname(origin.slice(5)) + "/" + path);
    }
  }
  return sources;
}

function refuseIgnoreSources(selected, cwd, common, admin) {
  // Keep symlink/.. components for the filesystem, as Git does.
  const configHome =
    process.env.XDG_CONFIG_HOME || (process.env.HOME && process.env.HOME + "/.config");
  const fallback = configHome ? configHome + "/git/ignore" : "";
  const value = git([
    "config",
    "--null",
    "--path",
    "--default=" + fallback,
    "--get",
    "core.excludesFile",
  ]);
  const excludes = pathDecoder.decode(value.subarray(0, -1));
  const rules = [
    text("rev-parse", "--path-format=absolute", "--git-path", "info/exclude"),
    ...configSources(cwd, common, admin),
  ];
  if (excludes) {
    rules.push(excludes);
  }
  const key = (path) => path.normalize("NFD").toLowerCase();
  const locations = new Set();
  for (const path of new Set(rules)) {
    const location = ruleLocation(isAbsolute(path) ? path : cwd + "/" + path);
    if (location !== null) {
      locations.add(key(location));
    }
  }
  for (const path of selected) {
    if (basename(path).toLowerCase() === ".gitignore" || locations.has(key(join(cwd, path)))) {
      throw new Error("Preparation recovery cannot select a Git ignore source: " + path);
    }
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
  refuseIgnoreSources(selected, cwd, common, admin);
  // Replay refuses ignored, untracked files at transition paths before it updates the index.
  const ignored = git([
    "--literal-pathspecs",
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
    "--",
    ...selected,
  ]);
  if (ignored.length) {
    throw new Error(
      "Selected ignored file would block preparation replay: " +
        ignored.toString("utf8").split("\0", 1)[0],
    );
  }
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
  function linkMissing(row, next) {
    const ready = join(targetDir, stagedName(row));
    fs.renameSync(ready, next);
    const checkAttempt = checkStamps([next]);
    try {
      fs.linkSync(next, row.path);
    } catch (error) {
      // Only this caller can attest that its link syscall returned ENOSPC.
      let readyToRetry = false;
      if (
        error?.code === "ENOSPC" &&
        error.syscall === "link" &&
        error.path === next &&
        error.dest === row.path
      ) {
        try {
          backupDirs();
          backupGuard();
          checkCustody();
          checkParents(row, manifest);
          const sameTarget = readEntry(next) === row.target;
          checkAttempt();
          if (sameTarget && !stat(ready) && !stat(row.path)) {
            fs.renameSync(next, ready);
            readyToRetry = true;
          }
        } catch (cause) {
          error.cause = cause;
        }
      }
      if (error instanceof Error) {
        error.message += readyToRetry
          ? "\nThe staged file is ready to retry. Free space, then repeat the same sealed plan."
          : "\nRecovery could not confirm a safe retry. Preserve the checkout and inspect the retained backup at " +
            resolve(dir);
      }
      throw error;
    }
  }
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
        linkMissing(row, next);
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
