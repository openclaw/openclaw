import { STAGED_INPUT_GIT_PATHSPEC } from "../../media/staged-inputs.js";
import {
  MAX_WORKSPACE_HASH_MEMO_BYTES,
  MAX_WORKSPACE_HASH_MEMO_ENTRIES,
  WORKSPACE_HASH_MEMO_JS,
} from "./workspace-hash-memo.js";
import {
  MAX_WORKSPACE_GIT_CANDIDATES,
  MAX_WORKSPACE_INVENTORY_ENTRIES,
  MAX_WORKSPACE_INVENTORY_PATH_BYTES,
  MAX_WORKSPACE_INVENTORY_TOTAL_BYTES,
  MAX_WORKSPACE_MANIFEST_BYTES,
} from "./workspace-inventory-limits.js";
import {
  REMOTE_WORKSPACE_MANIFEST_CANONICAL_JS,
  REMOTE_WORKSPACE_MANIFEST_REGISTRY_JS,
} from "./workspace-manifest-remote-script.js";
import {
  WORKSPACE_PATH_EXCLUSIONS_JS,
  WORKSPACE_STAGED_INPUT_OWNERSHIP_JS,
} from "./workspace-path-exclusions.js";
export { REMOTE_WORKSPACE_ACCEPTED_TRANSACTION_JS } from "./workspace-accepted-remote-script.js";
export { REMOTE_GIT_WORKSPACE_RETRY_RESET_JS } from "./workspace-mutation-remote-script.js";
export { REMOTE_WORKSPACE_SETUP_SCRIPT } from "./workspace-sync-setup-script.js";

export const REMOTE_GIT_WORKSPACE_SETUP_SCRIPT = String.raw`set -eu
workspace=$1
pack=$2
base=$3
author_name=$4
author_email=$5
cd "$workspace"
if ! command -v git >/dev/null 2>&1; then
  printf '%s\n' 'git is required for a git worker workspace' >&2
  exit 2
fi
case ${"${"}#base} in
  40) git init -q . ;;
  64) git init -q --object-format=sha256 . ;;
  *) printf '%s\n' 'invalid worker git base object id' >&2; exit 2 ;;
esac
git index-pack --stdin < "$pack" >/dev/null
printf '%s\n' "$base" > .git/shallow
actual=$(git rev-parse --verify "$base^{commit}")
if [ "$actual" != "$base" ]; then
  printf '%s\n' 'worker git base does not match the synced pack' >&2
  exit 2
fi
git update-ref refs/heads/openclaw-worker "$base"
git symbolic-ref HEAD refs/heads/openclaw-worker
git read-tree "$base"
git ls-files --stage -z | node -e '
const childProcess = require("node:child_process");
const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk));
process.stdin.on("end", () => {
  const paths = Buffer.concat(chunks)
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .flatMap((record) => {
      const separator = record.indexOf("\t");
      return separator >= 0 && record.startsWith("160000 ") ? [record.slice(separator + 1)] : [];
    });
  if (paths.length > 0) {
    childProcess.execFileSync("git", ["update-index", "--skip-worktree", "--", ...paths]);
  }
});'
rm -f -- "$pack"
if [ -n "$author_name" ]; then git config user.name "$author_name"; fi
if [ -n "$author_email" ]; then git config user.email "$author_email"; fi
`;

export const WORKSPACE_MANIFEST_PROGRAM = String.raw`const crypto = require("node:crypto");
const fs = manifestFilesystem;
const captureDiagnostics = require("node:diagnostics_channel").channel("openclaw.workspace.capture.step");
const path = require("node:path");
${WORKSPACE_PATH_EXCLUSIONS_JS}
${WORKSPACE_HASH_MEMO_JS}
const MAX_WORKSPACE_HASH_MEMO_ENTRIES = ${MAX_WORKSPACE_HASH_MEMO_ENTRIES};
const root = fs.realpathSync(process.argv[1]);
${WORKSPACE_STAGED_INPUT_OWNERSHIP_JS}
const requestedBaseCommit = process.argv[2] || null;
const eligibleOnly = process.argv[3] === "eligible";
const requestedManifestDigest = process.argv[3] === "resolve" ? process.argv[4] : null;
const publishedManifestDigest = process.argv[3] === "publish" ? process.argv[4] : null;
const memoMode = process.argv.at(-1) === "memo-v1";
const priorManifestDigests = [
  ...new Set(process.argv.slice(4).filter((value) => value && value !== "memo-v1" && !value.startsWith("memo:"))),
];
const MAX_WORKSPACE_GIT_CANDIDATES = ${MAX_WORKSPACE_GIT_CANDIDATES};
const MAX_WORKSPACE_INVENTORY_ENTRIES = ${MAX_WORKSPACE_INVENTORY_ENTRIES};
const MAX_WORKSPACE_INVENTORY_PATH_BYTES = ${MAX_WORKSPACE_INVENTORY_PATH_BYTES};
const MAX_WORKSPACE_INVENTORY_TOTAL_BYTES = ${MAX_WORKSPACE_INVENTORY_TOTAL_BYTES};
const MAX_WORKSPACE_MANIFEST_BYTES = ${MAX_WORKSPACE_MANIFEST_BYTES};
const entriesByPath = new Map();
let inventoryPathBytes = 0;
let eligibleBytes = 0;
const usedHashMemo = new Map();
const capturedHashMemo = new Map();
const metrics = {
  contentHashCount: 0,
  memoHitCount: 0,
  memoTruncatedCount: 0,
};
/** @returns {never} */
function fail(message) {
  throw new Error(message);
}
function readHashMemo() {
  if (!memoMode) return new Map();
  const raw = readManifestInput();
  if (Buffer.byteLength(raw) > MAX_WORKSPACE_HASH_MEMO_BYTES) {
    fail("workspace hash memo exceeds its byte limit");
  }
  let entries;
  try {
    entries = JSON.parse(raw);
  } catch {
    fail("invalid workspace hash memo");
  }
  if (
    !Array.isArray(entries) ||
    entries.length > MAX_WORKSPACE_HASH_MEMO_ENTRIES
  ) {
    fail("invalid workspace hash memo");
  }
  return new Map(entries);
}
const hashMemo = readHashMemo();
// Snapshot artifacts contain only stat identities and hashes, never file contents.
// The node OS/user is trusted, as for worker state; this is not an authenticity
// seal against code that can rewrite the node's own files or process memory.
// Block-level forks preserve inode/timestamps; a changed device or stat fact misses.
// Accept same-size, same-mtime, same-ctime edits, as with the in-process memo.
const memoFiles = [
  ...priorManifestDigests.map((digest) => path.join(process.env.HOME, ".openclaw-worker", "manifests", digest + ".memo")),
  ...process.argv.slice(4).filter((value) => value.startsWith("memo:")).map((value) => value.slice(5)),
];
for (const memoFile of memoFiles) {
  try {
    const saved = JSON.parse(readManifestFile(memoFile));
    if (!Array.isArray(saved) || saved.length > MAX_WORKSPACE_INVENTORY_ENTRIES || saved.some((entry) =>
      !Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" ||
      !/^worker:\d+:\d+:\d+:\d+:\d+$/.test(entry[0]) || typeof entry[1] !== "string" || !/^[a-f0-9]{64}$/.test(entry[1]))) continue;
    for (const [identity, hash] of saved) if (!hashMemo.has(identity)) hashMemo.set(identity, hash);
  } catch {
    // Missing, corrupt or unreadable optional memo: verify by hashing instead.
  }
}
${REMOTE_WORKSPACE_MANIFEST_CANONICAL_JS}
// A staging operation can create .git in a plain workspace. Only the admitted
// Git base enables build-cache projection; filesystem metadata is not admission.
const excludeBuildCaches = Boolean(requestedBaseCommit);
const retainedBuildCacheInputs = new Set();
function retainBuildCacheInput(relative) {
  for (const entry of buildCacheInputPaths([relative])) retainedBuildCacheInputs.add(entry);
}
function isRetainedWorkspaceInput(relative) {
  return isStagedInput(relative) || retainedBuildCacheInputs.has(relative);
}
function isExcludedWorkspacePath(relative) {
  return isDerivedWorkspacePath(relative, isRetainedWorkspaceInput(relative), excludeBuildCaches);
}
function recordEntry(relative, entry) {
  assertManifestCurrent();
  if (entriesByPath.has(relative)) return;
  if (entriesByPath.size + 1 > MAX_WORKSPACE_INVENTORY_ENTRIES) {
    fail("worker workspace manifest has too many entries");
  }
  inventoryPathBytes += Buffer.byteLength(relative);
  if (inventoryPathBytes > MAX_WORKSPACE_INVENTORY_PATH_BYTES) {
    fail("worker workspace manifest paths exceed their byte limit");
  }
  eligibleBytes +=
    entry.type === "file"
      ? entry.size
      : entry.type === "symlink"
        ? Buffer.byteLength(entry.target)
        : 0;
  if (eligibleBytes > MAX_WORKSPACE_INVENTORY_TOTAL_BYTES) {
    fail("worker workspace manifest exceeds its eligible byte limit");
  }
  entriesByPath.set(relative, entry);
}
function addEntry(relative) {
  if (
    !relative ||
    path.posix.isAbsolute(relative) ||
    path.posix.normalize(relative) !== relative ||
    relative === ".." ||
    relative.startsWith("../")
  ) {
    fail("unsafe worker workspace path: " + relative);
  }
  if (isExcludedWorkspacePath(relative)) return;
  if (entriesByPath.has(relative)) return;
  const absolute = path.join(root, relative);
  let stats;
  try {
    stats = fs.lstatSync(absolute, { bigint: true });
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return;
    throw error;
  }
  recordNode(relative, absolute, stats);
}
function recordNode(relative, absolute, stats) {
  const mode = Number(stats.mode & 0o777n);
  if (stats.isDirectory()) {
    recordEntry(relative, { path: relative, type: "directory", mode });
  } else if (stats.isFile()) {
    const identity = workspaceStatIdentity("worker", stats);
    const reusable = workspaceCtimeIsReusable(stats.ctimeNs, Date.now());
    const sha256 = reusable ? hashMemo.get(identity) : undefined;
    recordEntry(relative, { path: relative, type: "file", mode, size: Number(stats.size), sha256: sha256 ?? null });
    if (sha256) {
      capturedHashMemo.set(identity, sha256);
      usedHashMemo.set(identity, sha256);
      metrics.memoHitCount += 1;
    }
  } else if (stats.isSymbolicLink()) {
    const target = fs.readlinkSync(absolute);
    if (target.includes("\\") || path.posix.isAbsolute(target) || path.win32.parse(target).root) {
      fail("worker workspace symlink must be portable and relative: " + relative);
    }
    const resolvedTarget = path.resolve(path.dirname(absolute), target);
    if (resolvedTarget !== root && !resolvedTarget.startsWith(root + path.sep)) {
      fail("worker workspace symlink escapes the sync root: " + relative);
    }
    recordEntry(relative, { path: relative, type: "symlink", mode, target });
  } else {
    fail("unsupported worker workspace entry: " + relative);
  }
}
function addWithParents(relative) {
  if (isExcludedWorkspacePath(relative)) return;
  // Git lists a nested checkout as a directory marker without its contents.
  if (relative.endsWith("/")) {
    fail("Cannot capture nested Git repository " + JSON.stringify(relative.slice(0, -1)) +
      ". Move it outside the synchronized workspace and retry.");
  }
  const segments = relative.split("/");
  for (let index = 1; index < segments.length; index += 1) {
    addEntry(segments.slice(0, index).join("/"));
  }
  addEntry(relative);
}
function walk(relativeDirectory) {
  const absoluteDirectory = relativeDirectory ? path.join(root, relativeDirectory) : root;
  const names = [];
  let hasDerivedEntry = false;
  let hasIncludedEntry = false;
  const directory = fs.opendirSync(absoluteDirectory);
  try {
    for (;;) {
      const entry = directory.readSync();
      if (!entry) break;
      const relative = relativeDirectory ? relativeDirectory + "/" + entry.name : entry.name;
      if (!relativeDirectory && entry.name === ".git") continue;
      if (isExcludedWorkspacePath(relative)) {
        hasDerivedEntry = true;
        continue;
      }
      names.push(entry.name);
      if (names.length > MAX_WORKSPACE_INVENTORY_ENTRIES) {
        fail("worker workspace directory has too many entries");
      }
    }
  } finally {
    directory.closeSync();
  }
  for (const name of names.toSorted(comparePathNames)) {
    const relative = relativeDirectory ? relativeDirectory + "/" + name : name;
    const absolute = path.join(root, relative);
    const stats = fs.lstatSync(absolute, { bigint: true });
    if (stats.isDirectory()) {
      if (!walk(relative)) {
        hasDerivedEntry = true;
        continue;
      }
    }
    recordNode(relative, absolute, stats);
    hasIncludedEntry = true;
  }
  return hasIncludedEntry || !hasDerivedEntry;
}
function comparePathNames(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
async function nulPaths(args) {
  const value = await readManifestGit(root, ["-c", "core.fsmonitor=false", "ls-files", "-z", ...args], MAX_WORKSPACE_INVENTORY_PATH_BYTES);
  const paths = value.toString("utf8").split("\0").filter(Boolean);
  if (paths.length > MAX_WORKSPACE_GIT_CANDIDATES) {
    fail("worker workspace has too many Git path candidates");
  }
  return paths;
}
function readPriorManifestEntries(manifestRoot, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) fail("invalid prior workspace manifest digest");
  const raw = readManifestFile(path.join(manifestRoot, digest + ".json"));
  if (crypto.createHash("sha256").update(raw).digest("hex") !== digest) {
    fail("prior workspace manifest digest mismatch");
  }
  const prior = JSON.parse(raw);
  if (
    !prior ||
    prior.version !== 1 ||
    !Array.isArray(prior.entries) ||
    prior.entries.length > MAX_WORKSPACE_INVENTORY_ENTRIES
  ) {
    fail("invalid prior workspace manifest");
  }
  return prior.entries;
}
async function readIgnoredWorkspacePaths() {
  const includePath = path.join(root, ".worktreeinclude");
  const hasIncludes = fs.existsSync(includePath) && fs.lstatSync(includePath).isFile();
  const ignored = new Set(await nulPaths(["--full-name", "--others", "--ignored", "--exclude-standard",
    ...(hasIncludes ? [] : ["--", ${JSON.stringify(STAGED_INPUT_GIT_PATHSPEC)}]),
  ]));
  const included = [];
  if (hasIncludes) {
    // Standard excludes would select every ignored path, not just explicit inputs.
    for (const candidate of await nulPaths([
      "--full-name", "--others", "--ignored", "--exclude-from=" + includePath,
    ])) {
      if (ignored.has(candidate)) included.push(candidate);
    }
  }
  return { ignored, included };
}
async function initializeBuildCacheInputs() {
  if (!excludeBuildCaches) return undefined;
  for (const relative of await nulPaths(["--full-name", "--cached"])) {
    retainBuildCacheInput(relative);
  }
  const manifestRoot = path.join(process.env.HOME, ".openclaw-worker", "manifests");
  for (const digest of priorManifestDigests) {
    for (const entry of readPriorManifestEntries(manifestRoot, digest)) {
      if (!entry || typeof entry.path !== "string") fail("invalid prior workspace manifest entry");
      // Older receipts cannot distinguish generated caches from original inputs.
      // Preserve their exact paths while excluding newly generated descendants.
      retainBuildCacheInput(entry.path);
    }
  }
  const ignoredPaths = await readIgnoredWorkspacePaths();
  for (const relative of ignoredPaths.included) retainBuildCacheInput(relative);
  return ignoredPaths;
}
async function eligiblePaths(ignoredPaths) {
  const selected = new Set();
  let selectedPathBytes = 0;
  function addSelected(relative) {
    if (relative === ".openclaw-base.pack" || selected.has(relative)) return;
    if (selected.size + 1 > MAX_WORKSPACE_GIT_CANDIDATES) {
      fail("worker workspace has too many Git path candidates");
    }
    selectedPathBytes += Buffer.byteLength(relative) + 1;
    if (selectedPathBytes > MAX_WORKSPACE_INVENTORY_PATH_BYTES) {
      fail("worker workspace Git path candidates exceed their byte limit");
    }
    selected.add(relative);
    // Existing initial callers capture immediately after checkout/transfer,
    // before guest work. Preserve that selection, including host-staged inputs
    // absent from the worker index. Later captures have a prior receipt instead.
    if (excludeBuildCaches && priorManifestDigests.length === 0) {
      retainBuildCacheInput(relative);
    }
  }
  for (const relative of await nulPaths(["--full-name", "--cached", "--others", "--exclude-standard"])) {
    addSelected(relative);
  }
  const { ignored, included } = ignoredPaths ?? (await readIgnoredWorkspacePaths());
  for (const candidate of ignored) {
    if (isStagedInput(candidate)) addSelected(candidate);
  }
  for (const candidate of included) addSelected(candidate);
  for (const priorManifestDigest of priorManifestDigests) {
    const manifestRoot = path.join(process.env.HOME, ".openclaw-worker", "manifests");
    const priorEntries = readPriorManifestEntries(manifestRoot, priorManifestDigest);
    for (const entry of priorEntries) {
      if (!entry || typeof entry.path !== "string") fail("invalid prior workspace manifest entry");
    }
    for (const entry of projectWorkspaceEntries(
      priorEntries.toSorted(compareManifestPaths), isRetainedWorkspaceInput, excludeBuildCaches,
    )) {
      addSelected(entry.path);
    }
  }
  return [...selected].filter((relative) => !isExcludedWorkspacePath(relative)).toSorted(comparePathNames);
}
function assertSerializedManifestBudget(baseCommit, entries) {
  let bytes = Buffer.byteLength(JSON.stringify({ version: 1, baseCommit, entries: [] }));
  for (const [index, entry] of entries.entries()) {
    const projected =
      entry.type === "file" ? { ...entry, sha256: "0".repeat(64) } : entry;
    bytes += Buffer.byteLength(JSON.stringify(canonicalEntry(projected)));
    if (index > 0) bytes += 1;
    if (bytes > MAX_WORKSPACE_MANIFEST_BYTES) {
      fail("worker workspace manifest exceeds its serialized byte limit");
    }
  }
}
async function hashFiles(entries) {
  // Inventory file sizes can change before open; reserve their actual sizes below.
  let openedBytes = entries.reduce(
    (bytes, entry) => bytes + (entry.type === "symlink" ? Buffer.byteLength(entry.target) : 0),
    0,
  );
  let next = 0;
  let failure;
  const controller = new AbortController();
  const stop = (error) => {
    if (!failure) {
      failure = { error };
      controller.abort(error);
    }
  };
  async function worker() {
    while (next < entries.length) {
      if (failure) return;
      const entry = entries[next++];
      if (entry.type !== "file") {
        continue;
      }
      if (entry.sha256) {
        openedBytes += entry.size;
        if (openedBytes > MAX_WORKSPACE_INVENTORY_TOTAL_BYTES) fail("worker workspace manifest exceeds its eligible byte limit");
        continue;
      }
      const absolute = path.join(root, entry.path);
      const startedAtMs = Date.now();
      let handle;
      try {
        assertManifestCurrent();
        handle = await fs.promises.open(
          absolute,
          fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
        );
        controller.signal.throwIfAborted();
        const before = await handle.stat({ bigint: true });
        controller.signal.throwIfAborted();
        if (!before.isFile()) fail("worker workspace file changed while it was being read");
        const openedSize = Number(before.size);
        openedBytes += openedSize;
        if (openedBytes > MAX_WORKSPACE_INVENTORY_TOTAL_BYTES) {
          fail("worker workspace manifest exceeds its eligible byte limit");
        }
        const identity = workspaceStatIdentity("worker", before);
        const reusable = workspaceCtimeIsReusable(before.ctimeNs, startedAtMs);
        let sha256 = reusable ? hashMemo.get(identity) : undefined;
        if (sha256) {
          metrics.memoHitCount += 1;
        } else {
          const hash = crypto.createHash("sha256");
          const stream = handle.createReadStream({ autoClose: false, signal: controller.signal });
          let bytes = 0;
          for await (const chunk of stream) {
            bytes += chunk.length;
            if (bytes > openedSize) fail("worker workspace file changed while it was being read");
            hash.update(chunk);
          }
          sha256 = hash.digest("hex");
          metrics.contentHashCount += 1;
        }
        const after = await handle.stat({ bigint: true });
        if (workspaceStatIdentity("worker", after) !== identity) {
          fail("worker workspace file changed while it was being read");
        }
        entry.mode = Number(after.mode & 0o777n);
        entry.size = Number(after.size);
        entry.sha256 = sha256;
        capturedHashMemo.set(identity, sha256);
        if (reusable) usedHashMemo.set(identity, sha256);
      } catch (error) {
        stop(error);
      } finally {
        try {
          await handle?.close();
        } catch (error) {
          stop(error);
        }
      }
    }
  }
  // The standalone child cannot import the shared pool. Stop admission on the
  // first failure and join every reader before publishing or returning it.
  await Promise.all(Array.from({ length: Math.min(4, entries.length) }, worker));
  if (failure) throw failure.error;
}
function ensurePrivateDirectory(directory) {
  try {
    const stats = fs.lstatSync(directory);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      fail("unsafe worker manifest directory");
    }
  } catch (error) {
    if (error && error.code === "ENOENT") {
      fs.mkdirSync(directory, { mode: 0o700 });
    } else {
      throw error;
    }
  }
  fs.chmodSync(directory, 0o700);
}
${REMOTE_WORKSPACE_MANIFEST_REGISTRY_JS}
async function readPublishedManifest() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += value.byteLength;
    if (bytes > MAX_WORKSPACE_MANIFEST_BYTES) {
      fail("published workspace manifest exceeds its byte limit");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
function preserveWindowsFileModes(entries, manifestRoot) {
  if (process.platform !== "win32" || priorManifestDigests.length === 0) return;
  const modes = new Map();
  for (const digest of priorManifestDigests) {
    for (const entry of readPriorManifestEntries(manifestRoot, digest)) {
      if (entry.type === "file" && !modes.has(entry.path)) {
        if (entry.mode !== 0o644 && entry.mode !== 0o755) {
          fail("invalid prior workspace file mode");
        }
        modes.set(entry.path, entry.mode);
      }
    }
  }
  // Windows cannot persist POSIX execute bits; the authenticated prior manifest owns them.
  for (const entry of entries) {
    if (entry.type === "file" && modes.has(entry.path)) entry.mode = modes.get(entry.path);
  }
}
async function main() {
  assertManifestCurrent();
  const workerRoot = path.join(process.env.HOME, ".openclaw-worker");
  const manifestRoot = path.join(workerRoot, "manifests");
  ensurePrivateDirectory(workerRoot);
  ensurePrivateDirectory(manifestRoot);
  if (publishedManifestDigest) {
    const manifest = await readPublishedManifest();
    if (crypto.createHash("sha256").update(manifest).digest("hex") !== publishedManifestDigest) {
      fail("published workspace manifest digest mismatch");
    }
    publishManifest(manifestRoot, manifest);
    process.stdout.write("sha256:" + publishedManifestDigest + "\n");
    return;
  }
  if (requestedManifestDigest) {
    process.stdout.write("sha256:" + resolveManifest(manifestRoot, requestedManifestDigest) + "\n");
    return;
  }
  const ignoredPaths = await initializeBuildCacheInputs();
  assertManifestCurrent();
  // Git owns input eligibility, including authenticated staged inputs. Results
  // additionally retain authored artifacts without enrolling unrelated ignored files.
  if (eligibleOnly || requestedBaseCommit) {
    for (const relative of await eligiblePaths(ignoredPaths)) addWithParents(relative);
    if (!eligibleOnly) {
      const absolute = path.join(root, ".artifacts");
      const stats = fs.lstatSync(absolute, { throwIfNoEntry: false, bigint: true });
      if (stats && (!stats.isDirectory() || walk(".artifacts"))) {
        recordNode(".artifacts", absolute, stats);
      }
    }
  } else {
    walk("");
  }
  const entries = [...entriesByPath.values()];
  assertSerializedManifestBudget(requestedBaseCommit, entries);
  const hashStartedAt = captureDiagnostics.hasSubscribers ? performance.now() : 0;
  await hashFiles(entries);
  if (captureDiagnostics.hasSubscribers) captureDiagnostics.publish({ step: "content hash pass", elapsedMs: performance.now() - hashStartedAt, contentHashCount: metrics.contentHashCount, memoHitCount: metrics.memoHitCount });
  preserveWindowsFileModes(entries, manifestRoot);
  const manifest = serializeManifest(requestedBaseCommit, entries);
  assertManifestCurrent();
  const digest = publishManifest(manifestRoot, manifest);
  // Keep the full bounded inventory locally; transport memos retain their smaller cap.
  // Record recent hashes too, but the existing ctime safety window still gates reuse.
  const memoPath = path.join(manifestRoot, digest + ".memo");
  const temporaryMemo = memoPath + "." + process.pid + "." + crypto.randomBytes(4).toString("hex");
  try {
    const saved = JSON.stringify([...capturedHashMemo]);
    if (Buffer.byteLength(saved) <= MAX_WORKSPACE_MANIFEST_BYTES) {
      fs.writeFileSync(temporaryMemo, saved, { flag: "wx", mode: 0o600 });
      fs.renameSync(temporaryMemo, memoPath);
    }
  } catch {
    console.warn("Workspace hash memo could not be saved; future verification will rehash");
  } finally {
    fs.rmSync(temporaryMemo, { force: true });
  }
  const manifestRef = "sha256:" + digest;
  if (memoMode) {
    const memo = selectWorkerWorkspaceHashMemoEntries(
      usedHashMemo, MAX_WORKSPACE_HASH_MEMO_ENTRIES, MAX_WORKSPACE_HASH_MEMO_BYTES,
    );
    metrics.memoTruncatedCount = usedHashMemo.size - memo.length;
    process.stdout.write(JSON.stringify({
      version: 1,
      manifestRef,
      memo,
      metrics,
    }) + "\n");
  } else {
    process.stdout.write(manifestRef + "\n");
  }
}
`;

export function createRemoteWorkspaceManifestScript(
  maxHashMemoBytes = MAX_WORKSPACE_HASH_MEMO_BYTES,
): string {
  return String.raw`const childProcess = require("node:child_process");
const MAX_WORKSPACE_HASH_MEMO_BYTES = ${maxHashMemoBytes};
const manifestFilesystem = require("node:fs");
${WORKSPACE_MANIFEST_PROGRAM}
function readManifestInput() { return fs.readFileSync(0, "utf8"); }
function assertManifestCurrent() {}
async function readManifestGit(root, args, maxBuffer) {
  return childProcess.execFileSync("git", ["-C", root, ...args], {
    encoding: "buffer", maxBuffer, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  });
}
/** @param {unknown} error */
function reportFailure(error) {
  process.stderr.write(String(error instanceof Error ? error.stack ?? error.message : error) + "\n");
  process.exitCode = 1;
}
main().catch(reportFailure);`;
}

export const REMOTE_WORKSPACE_MANIFEST_JS = createRemoteWorkspaceManifestScript();

// Gateways on another version ship the same capture program with their own memo byte cap, so
// the resident node host recognizes any cap of the current program instead of exact-matching
// one script and falling back to spawning `node -e <program>`, which exceeds the Windows
// command-line limit. Any other script change still belongs to the child process path.
const REMOTE_WORKSPACE_MANIFEST_MEMO_DECLARATION = `const MAX_WORKSPACE_HASH_MEMO_BYTES = ${MAX_WORKSPACE_HASH_MEMO_BYTES};`;
const REMOTE_WORKSPACE_MANIFEST_SCRIPT_PREFIX = REMOTE_WORKSPACE_MANIFEST_JS.slice(
  0,
  REMOTE_WORKSPACE_MANIFEST_JS.indexOf(REMOTE_WORKSPACE_MANIFEST_MEMO_DECLARATION),
);
const REMOTE_WORKSPACE_MANIFEST_SCRIPT_SUFFIX = REMOTE_WORKSPACE_MANIFEST_JS.slice(
  REMOTE_WORKSPACE_MANIFEST_JS.indexOf(REMOTE_WORKSPACE_MANIFEST_MEMO_DECLARATION) +
    REMOTE_WORKSPACE_MANIFEST_MEMO_DECLARATION.length,
);

/** Returns the memo byte cap declared by the shipped capture program, or null for any other script. */
export function parseRemoteWorkspaceManifestScript(script: string): number | null {
  if (
    !script.startsWith(REMOTE_WORKSPACE_MANIFEST_SCRIPT_PREFIX) ||
    !script.endsWith(REMOTE_WORKSPACE_MANIFEST_SCRIPT_SUFFIX)
  ) {
    return null;
  }
  const declaration = script.slice(
    REMOTE_WORKSPACE_MANIFEST_SCRIPT_PREFIX.length,
    script.length - REMOTE_WORKSPACE_MANIFEST_SCRIPT_SUFFIX.length,
  );
  const match = /^const MAX_WORKSPACE_HASH_MEMO_BYTES = ([1-9][0-9]{0,8});$/u.exec(declaration);
  return match ? Number(match[1]) : null;
}
