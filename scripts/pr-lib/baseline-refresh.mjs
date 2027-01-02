import { isUtf8 } from "node:buffer";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectRunUrl } from "../lib/direct-run.mjs";
import {
  baselineProofContinuation,
  baselineProofContinuationRequest,
} from "./correction-continuation.mjs";
import { validateCorrectionReview } from "./correction-review-policy.mjs";
import {
  inspectGitObjects,
  objectBatchBytes,
  objectBatchCount,
  readGitBlobs,
} from "./git-object-batch.mjs";
import { incomingReview } from "./incoming-review.mjs";
import {
  evidenceReplay,
  readRegular,
  requireCheckout,
  requireOperationOwner,
} from "./preparation-state.mjs";
import { validateReviewArtifacts } from "./review-artifacts.mjs";
import { worktreeEntry } from "./review-transition-state.mjs";

const executable = process.env.OPENCLAW_PR_GIT || process.env.GIT_EXEC || "git";
const bindingPath = ".local/prepare-baseline.json";
const signingRequestPath = (oid) => `.local/prepare-baseline-signing.${oid}.json`;
const oidPattern = /^[a-f0-9]{40}$/u;
const modes = new Set(["100644", "100755", "120000"]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const present = (path) => Boolean(fs.lstatSync(path, { throwIfNoEntry: false }));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function git(args, options = {}) {
  return execFileSync(executable, args, { maxBuffer: Infinity, ...options });
}

function gitWithInput(args, input, options = {}) {
  return new Promise((resolveOutput, reject) => {
    let result;
    let closed = false;
    let inputClosed = false;
    let inputComplete = false;
    let inputError;
    let inputKillRequested = false;
    let status = null;
    let signal = null;
    let settled = false;
    const settle = () => {
      if (!closed || !inputClosed || !result || settled) {
        return;
      }
      settled = true;
      const inputTerminatedChild = inputKillRequested && signal === "SIGTERM";
      const error =
        (inputTerminatedChild ? inputError : result.error) ??
        inputError ??
        (!inputComplete
          ? new Error("Git stdin closed before captured input completed.")
          : undefined);
      if (result.stderr?.length) {
        process.stderr.write(result.stderr);
      }
      if (error) {
        const cause = error === inputError ? result.error : inputError;
        if (cause && cause !== error) {
          error.cause = cause;
        }
        const stdout = child.pid ? result.stdout : undefined;
        const stderr = child.pid ? result.stderr : undefined;
        Object.assign(error, {
          pid: child.pid ?? 0,
          status: child.pid ? status : null,
          signal,
          stdout,
          stderr,
          output: child.pid ? [null, stdout, stderr] : null,
        });
        reject(error instanceof Error ? error : new Error(String(error)));
      } else {
        resolveOutput(result.stdout);
      }
    };
    const child = execFile(
      executable,
      args,
      { maxBuffer: Infinity, encoding: "buffer", ...options },
      (error, stdout, stderr) => {
        result = { error, stdout, stderr };
        settle();
      },
    );
    child.once("close", (code, childSignal) => {
      status = code;
      signal = childSignal;
      closed = true;
      settle();
    });
    const failInput = (error) => {
      if (!inputError) {
        inputError = error;
        inputKillRequested = child.kill();
      }
    };
    if (child.stdin) {
      child.stdin.once("close", () => {
        inputClosed = true;
        settle();
      });
      child.stdin.once("error", failInput);
      try {
        child.stdin.end(input, (error) => {
          if (error) {
            failInput(error);
          } else {
            inputComplete = true;
          }
          settle();
        });
      } catch (error) {
        failInput(error);
      }
    } else {
      inputClosed = true;
    }
  });
}

const text = (...args) => decoder.decode(git(args)).trim();
// This invocation keeps one Git executable and repository. Reuse only captured
// bytes, never authority or signature validation; new payloads still pass Git's
// collision checks and large evidence remains uncached.
const capturedHashes = new Map();
const capturedHashEntries = 1024;
const capturedHashBudget = 8 * 1024 * 1024;
let capturedHashBytes = 0;

async function hash(bytes, write = false) {
  const key =
    !write && bytes.length <= capturedHashBudget ? `${bytes.length}:${digest(bytes)}` : undefined;
  const cached = key && capturedHashes.get(key);
  if (cached && cached.bytes.equals(bytes)) {
    return cached.oid;
  }
  // Hash the captured bytes through stdin, never re-read the authority pathname.
  // Object writes must run even when these bytes were previously checked.
  const oid = decoder
    .decode(
      await gitWithInput(
        ["hash-object", "--no-filters", ...(write ? ["-w"] : []), "--stdin"],
        bytes,
      ),
    )
    .trim();
  if (
    key &&
    !cached &&
    capturedHashes.size < capturedHashEntries &&
    capturedHashBytes + bytes.length <= capturedHashBudget
  ) {
    capturedHashes.set(key, { bytes: Buffer.from(bytes), oid });
    capturedHashBytes += bytes.length;
  }
  return oid;
}

function exactKeys(value, keys) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !keys.includes(key))
  ) {
    throw new Error("Unexpected baseline refresh record fields.");
  }
}

function safePath(path) {
  if (typeof path !== "string" || !path) {
    throw new Error(`Unsupported product path: ${JSON.stringify(path)}`);
  }
  for (const character of path) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) {
      throw new Error(`Unsupported product path: ${JSON.stringify(path)}`);
    }
  }
  if (
    path.includes("\\") ||
    path
      .split("/")
      .some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git") ||
    path.split("/")[0].toLowerCase() === ".local"
  ) {
    throw new Error(`Unsupported product path: ${JSON.stringify(path)}`);
  }
  return path;
}

function paths(from, to, validate = true) {
  const changed = decoder
    .decode(
      git([
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--name-only",
        "-z",
        from,
        to,
        "--",
      ]),
    )
    .split("\0")
    .filter(Boolean);
  return validate ? changed.map(safePath) : changed;
}

function tree(commit, selection) {
  const entries = new Map();
  for (const line of decoder.decode(git(["ls-tree", "-r", "-z", commit])).split("\0")) {
    if (!line) {
      continue;
    }
    const match = /^([0-7]{6}) (?:blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/u.exec(line);
    if (!match) {
      throw new Error("Invalid baseline tree entry.");
    }
    const [, mode, oid, path] = match;
    selection?.allPaths.add(path);
    if (!selection || selection.changedPaths.has(path)) {
      entries.set(path, { mode, oid });
    }
  }
  return entries;
}

const same = (left, right) => left?.mode === right?.mode && left?.oid === right?.oid;

function entry(value, objects) {
  if (value === null) {
    return;
  }
  exactKeys(value, ["mode", "oid"]);
  if (
    !modes.has(value.mode) ||
    !oidPattern.test(value.oid) ||
    objects.get(value.oid)?.type !== "blob"
  ) {
    throw new Error("Invalid baseline blob or mode.");
  }
}

async function resolveConflict(conflict, supplied, manifestPath) {
  exactKeys(supplied, ["path", "base", "source", "baseline", "resolved"]);
  const values = [supplied.base, supplied.source, supplied.baseline];
  if (!manifestPath) {
    values.push(supplied.resolved);
  }
  const objects = await inspectGitObjects(gitWithInput, [
    ...new Set(values.map((value) => value?.oid).filter((oid) => oidPattern.test(oid))),
  ]);
  for (const name of ["base", "source", "baseline"]) {
    entry(supplied[name], objects);
    if (!same(supplied[name], conflict[name])) {
      throw new Error(`Stale ${name} resolution for ${conflict.path}.`);
    }
  }
  if (supplied.resolved === null) {
    return { ...conflict, resolved: null };
  }
  if (!manifestPath) {
    entry(supplied.resolved, objects);
    return { ...conflict, resolved: supplied.resolved };
  }
  exactKeys(supplied.resolved, ["mode", "file", "sha256"]);
  const { mode, file, sha256 } = supplied.resolved;
  if (!modes.has(mode) || !/^[a-f0-9]{64}$/u.test(sha256)) {
    throw new Error("Invalid resolution mode or digest.");
  }
  safePath(file);
  let parent = dirname(resolve(manifestPath));
  for (const part of file.split("/").slice(0, -1)) {
    parent = join(parent, part);
    if (!fs.lstatSync(parent).isDirectory()) {
      throw new Error("Resolution path traverses a non-directory.");
    }
  }
  const bytes = readRegular(resolve(dirname(manifestPath), file));
  if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error(`Resolution bytes changed for ${conflict.path}.`);
  }
  return { ...conflict, resolved: { mode, oid: await hash(bytes, true) } };
}

function planPath(path, base, candidate, main) {
  const input = { path, base, source: candidate, baseline: main };
  if (same(main, base) || same(main, candidate)) {
    return { ...input, kind: "resolved", resolved: candidate };
  }
  if (
    !base ||
    !candidate ||
    !main ||
    [base, candidate, main].some((value) => value.mode === "120000")
  ) {
    return { ...input, kind: "conflict" };
  }
  const mode =
    candidate.mode === base.mode
      ? main.mode
      : main.mode === base.mode || main.mode === candidate.mode
        ? candidate.mode
        : null;
  if (mode === null) {
    return { ...input, kind: "conflict" };
  }
  const oid =
    candidate.oid === base.oid
      ? main.oid
      : main.oid === base.oid || main.oid === candidate.oid
        ? candidate.oid
        : null;
  return oid
    ? { ...input, kind: "resolved", resolved: { mode, oid } }
    : { ...input, kind: "merge", mode };
}

function mergeInputReader(plans, supplied) {
  const window = new Map();
  return async (index) => {
    if (!window.has(index)) {
      const pending = [];
      for (let next = index; next < plans.length; next++) {
        const plan = plans[next];
        if (next !== index && supplied.has(plan.path)) {
          break;
        }
        if (plan.kind === "merge") {
          if ((pending.length + 1) * 3 > objectBatchCount) {
            break;
          }
          pending.push({ index: next, entries: [plan.baseline, plan.base, plan.source] });
        }
        if (supplied.has(plan.path)) {
          break;
        }
      }
      const objects = await inspectGitObjects(
        gitWithInput,
        pending.flatMap(({ entries }) => entries.map(({ oid }) => oid)),
      );
      const selected = [];
      let bytes = 0;
      for (const item of pending) {
        const infos = item.entries.map(({ oid }) => objects.get(oid));
        if (infos.some((info) => info?.type !== "blob")) {
          if (!selected.length) {
            return readGitBlobs(
              gitWithInput,
              item.entries.map(({ oid }) => objects.get(oid) ?? { oid, type: "missing", size: 0 }),
            );
          }
          break;
        }
        const size = infos.reduce((total, info) => total + info.size, 0);
        if (selected.length && bytes + size > objectBatchBytes) {
          break;
        }
        selected.push({ index: item.index, infos });
        bytes += size;
        if (bytes >= objectBatchBytes) {
          break;
        }
      }
      const inputs = await readGitBlobs(
        gitWithInput,
        selected.flatMap(({ infos }) => infos),
      );
      for (const [position, item] of selected.entries()) {
        window.set(item.index, inputs.slice(position * 3, position * 3 + 3));
      }
    }
    const inputs = window.get(index);
    window.delete(index);
    return inputs;
  };
}

async function materialize(source, baseline, resolutions, manifestPath) {
  const bases = text("merge-base", "--all", source, baseline).split("\n");
  if (bases.length !== 1 || !oidPattern.test(bases[0])) {
    throw new Error("Baseline refresh requires one source/baseline fork base.");
  }
  const forkBase = bases[0];
  const changed = paths(forkBase, source);
  if (!changed.length) {
    throw new Error("Baseline refresh has no product delta.");
  }
  const changedPaths = new Set(changed);
  const allPaths = new Set();
  const [baseTree, sourceTree, baselineTree] = [forkBase, source, baseline].map((commit) =>
    tree(commit, { changedPaths, allPaths }),
  );
  const overlaps = new Set();
  for (const path of allPaths) {
    for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
      const ancestor = path.slice(0, end);
      if (allPaths.has(ancestor)) {
        overlaps.add(ancestor);
        overlaps.add(path);
      }
    }
  }
  for (const path of changed) {
    for (const entries of [baseTree, sourceTree, baselineTree]) {
      const value = entries.get(path);
      if (value && !modes.has(value.mode)) {
        throw new Error(`Unsupported product mode at ${path}.`);
      }
    }
    if (overlaps.has(path)) {
      throw new Error(`Directory/file overlap requires a separate source repair: ${path}.`);
    }
  }
  if (
    !Array.isArray(resolutions) ||
    new Set(resolutions.map((item) => item?.path)).size !== resolutions.length
  ) {
    throw new Error("Duplicate or invalid conflict resolutions.");
  }
  const supplied = new Map(resolutions.map((item) => [item.path, item]));
  const plans = changed.map((path) =>
    planPath(
      path,
      baseTree.get(path) ?? null,
      sourceTree.get(path) ?? null,
      baselineTree.get(path) ?? null,
    ),
  );
  const readInputs = mergeInputReader(plans, supplied);
  const retained = [];
  const directory = fs.mkdtempSync(join(tmpdir(), "openclaw-pr-baseline-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(directory, "index") };
  const indexGit = (args, options = {}) => git(args, { env, ...options });
  const indexUpdates = [];
  const setEntry = (path, value) => {
    const line = value ? `${value.mode} ${value.oid}\t${path}\0` : `0 ${"0".repeat(40)}\t${path}\0`;
    indexUpdates.push(line);
  };
  try {
    indexGit(["read-tree", baseline]);
    const conflicts = [];
    for (const [planIndex, plan] of plans.entries()) {
      const { path, base, source: candidate, baseline: main } = plan;
      if (plan.kind === "resolved") {
        setEntry(path, plan.resolved);
        continue;
      }
      let conflict = plan.kind === "conflict";
      if (plan.kind === "merge") {
        const inputs = await readInputs(planIndex);
        let oid;
        // NUL-containing competing edits require an explicit blob resolution.
        conflict = inputs.some((bytes) => bytes.includes(0));
        if (!conflict) {
          const files = ["baseline", "base", "source"].map((name, index) => {
            const file = join(directory, name);
            fs.writeFileSync(file, inputs[index], { mode: 0o600 });
            return file;
          });
          // merge-file uses built-in Myers, without attributes/custom drivers.
          // Explicit style also makes reconstruction independent of config.
          const result = spawnSync(executable, ["merge-file", "--stdout", "--diff3", ...files], {
            env,
            maxBuffer: Infinity,
          });
          if (result.error) {
            throw result.error;
          }
          conflict = result.status >= 1 && result.status <= 127;
          if (result.status !== 0 && !conflict) {
            throw new Error(
              `Cannot replay ${path}: ${result.signal ?? decoder.decode(result.stderr)}`,
            );
          }
          if (!conflict) {
            oid = await hash(result.stdout, true);
          }
        }
        if (!conflict) {
          setEntry(path, { mode: plan.mode, oid });
        }
      }
      if (!conflict) {
        continue;
      }
      const input = { path, base, source: candidate, baseline: main };
      conflicts.push(input);
      const resolution = supplied.get(path);
      if (resolution) {
        const bound = await resolveConflict(input, resolution, manifestPath);
        retained.push(bound);
        setEntry(path, null);
        if (bound.resolved) {
          setEntry(path, bound.resolved);
        }
        supplied.delete(path);
      } else {
        // Report every native conflict while leaving the baseline entry intact.
        setEntry(path, null);
        if (main) {
          setEntry(path, main);
        }
      }
    }
    if (retained.length !== conflicts.length || supplied.size) {
      throw new Error(
        `Expected exactly the computed conflict resolutions: ${JSON.stringify(conflicts)}`,
      );
    }
    // Git consumes these records in order, including deletion before replacement.
    await gitWithInput(["update-index", "-z", "--index-info"], indexUpdates.join(""), { env });
    const resultTree = decoder.decode(indexGit(["write-tree"])).trim();
    if (paths(baseline, resultTree).some((path) => !changedPaths.has(path))) {
      throw new Error(
        "Baseline materialization changed an entry outside the complete product delta.",
      );
    }
    return { forkBase, paths: changed, resolutions: retained, tree: resultTree };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function bindingAt(anchor, suppliedBytes) {
  const markers = text("show", "-s", "--format=%B", anchor).match(
    /^Baseline-Refresh: ([a-f0-9]{40})$/gmu,
  );
  if (markers?.length !== 1) {
    throw new Error("Missing signed baseline refresh binding.");
  }
  const oid = markers[0].slice("Baseline-Refresh: ".length);
  const bytes = suppliedBytes ?? readRegular(bindingPath);
  if ((await hash(bytes)) !== oid) {
    throw new Error("Retained baseline binding differs from the signed candidate.");
  }
  const record = JSON.parse(decoder.decode(bytes));
  exactKeys(record, [
    "version",
    "pr",
    "sourceHead",
    "baselineHead",
    "capturedMain",
    "forkBase",
    "tree",
    "incomingHead",
    "incomingReviewOid",
    "archive",
    "authority",
    "resolutions",
    ...(Object.hasOwn(record, "sourceAdmission") ? ["sourceAdmission"] : []),
    ...(Object.hasOwn(record, "incomingSource") ? ["incomingSource"] : []),
    ...(record.version === 2 ? ["purpose", "proofSource"] : []),
    ...(Object.hasOwn(record, "coauthors") ? ["coauthors"] : []),
  ]);
  if (
    ![1, 2].includes(record.version) ||
    (record.version === 2 && (record.purpose !== "proof" || record.incomingSource)) ||
    (Object.hasOwn(record, "incomingSource") &&
      (record.incomingSource !== true ||
        Object.hasOwn(record, "sourceAdmission") ||
        record.sourceHead !== record.incomingHead)) ||
    !Number.isSafeInteger(record.pr) ||
    record.pr < 1 ||
    ![
      record.sourceHead,
      record.baselineHead,
      record.capturedMain,
      record.forkBase,
      record.tree,
      record.incomingHead,
      record.incomingReviewOid,
    ].every((value) => oidPattern.test(value)) ||
    !/^\.local\/prep-evidence\.[A-Za-z0-9]+$/u.test(record.archive)
  ) {
    throw new Error("Invalid baseline refresh binding.");
  }
  if (Object.hasOwn(record, "coauthors")) {
    const coauthors = additionalCoauthors(record.coauthors);
    if (
      record.version !== 2 ||
      !coauthors.length ||
      JSON.stringify(coauthors) !== JSON.stringify(record.coauthors)
    ) {
      throw new Error("Invalid baseline co-author metadata.");
    }
  }
  if (text("show", "-s", "--format=%P", anchor) !== `${record.sourceHead} ${record.baselineHead}`) {
    throw new Error("Refreshed candidate lost its ordered source and baseline parents.");
  }
  git(["verify-commit", anchor]);
  git(["verify-commit", record.sourceHead]);
  if (
    Object.hasOwn(record, "coauthors") &&
    JSON.stringify(sourceCoauthors(anchor)) !==
      JSON.stringify(baselineCoauthors(record.sourceHead, record.coauthors))
  ) {
    throw new Error("Baseline candidate co-author credit differs from its signed binding.");
  }
  git(["merge-base", "--is-ancestor", record.incomingHead, record.sourceHead]);
  git(["merge-base", "--is-ancestor", record.baselineHead, record.capturedMain]);
  const replay = await materialize(record.sourceHead, record.baselineHead, record.resolutions);
  if (
    replay.forkBase !== record.forkBase ||
    replay.tree !== record.tree ||
    text("rev-parse", `${anchor}^{tree}`) !== replay.tree
  ) {
    throw new Error("Baseline refresh tree does not reproduce the complete product delta.");
  }
  paths(record.sourceHead, anchor);
  return { record, oid, bytes, paths: replay.paths };
}

const authorityPaths = [
  ".local/prep-context.env",
  ".local/pr-meta.json",
  ".local/pr-meta.env",
  ".local/review.json",
  ".local/correction-review.json",
  ".local/correction-incoming-review.json",
  ".local/prep.env",
  ".local/prepare-push-result.env",
  ".local/prepare-sync-result.env",
  bindingPath,
];
async function captureAuthority() {
  const authority = [];
  for (const path of authorityPaths) {
    authority.push([path, present(path) ? await hash(readRegular(path)) : "absent"]);
  }
  return Object.fromEntries(authority);
}

const retiredNames = [
  "gates.env",
  "prep.env",
  "correction-review.json",
  "correction-review.md",
  "correction-incoming-review.json",
  "correction-incoming-review.md",
  "pending-proof-acceptance.json",
];
const publicationNames = ["prepare-push-result.env", "prepare-sync-result.env"];

async function continuationBaseline(
  pr,
  head,
  anchor,
  bindingOid,
  retained,
  incoming,
  review,
  main,
) {
  if (!oidPattern.test(main)) {
    throw new Error("Missing authenticated continuation main checkpoint.");
  }
  const binding = await bindingAt(anchor, readRegular(join(retained, "prepare-baseline.json")));
  if (
    binding.oid !== bindingOid ||
    binding.record.pr !== pr ||
    binding.record.incomingHead !== incoming ||
    binding.record.incomingReviewOid !== review
  ) {
    throw new Error("Continuation baseline authority changed.");
  }
  git(["merge-base", "--is-ancestor", anchor, head]);
  // A signed claim alone cannot authenticate main. The shell owner supplies its
  // private canonical checkpoint, never a caller-selected or shared tracking ref.
  git(["merge-base", "--is-ancestor", binding.record.baselineHead, main]);
  if (binding.record.version === 2) {
    await retainedAuthority({ ...binding, anchor });
  }
  // Historical review is not current approval; continuation separately validates
  // publication lineage and the fresh incoming review before replacing authority.
  return binding.record.baselineHead;
}

async function publicationLineage(pr, head, anchor, bindingOid, retained) {
  const binding = await bindingAt(anchor, readRegular(join(retained, "prepare-baseline.json")));
  const { record } = binding;
  if (binding.oid !== bindingOid || record.pr !== pr) {
    throw new Error("Continuation baseline identity changed.");
  }
  git(["merge-base", "--is-ancestor", anchor, head]);
  exactKeys(record.authority, authorityPaths);
  // This authenticates historical publication inputs, not the old READY review.
  // Fresh incoming/candidate reviews replace authority; lost metadata is never rebuilt.
  await proofInventory([record.archive]);
  for (const name of ["prep-context.env", "correction-incoming-review.json", ...publicationNames]) {
    const expected = record.authority[`.local/${name}`];
    const path = join(record.archive, name);
    if (expected === "absent" && publicationNames.includes(name)) {
      if (present(path)) {
        throw new Error(`Unexpected retained publication evidence: ${path}`);
      }
    } else if (!oidPattern.test(expected) || (await hash(readRegular(path))) !== expected) {
      throw new Error(`Retained publication lineage changed: ${name}`);
    }
  }
  const originalReview = record.proofSource?.continuation
    ? record.authority[".local/correction-incoming-review.json"]
    : record.incomingReviewOid;
  const originalIncoming = record.proofSource?.continuation
    ? JSON.parse(readRegular(join(record.archive, "correction-incoming-review.json"))).pr?.headSha
    : record.incomingHead;
  if (
    record.authority[".local/correction-incoming-review.json"] !== originalReview ||
    !oidPattern.test(originalIncoming)
  ) {
    throw new Error("Retained publication incoming review changed.");
  }
  process.stdout.write(
    JSON.stringify({
      archive: record.archive,
      incoming: originalIncoming,
      review: originalReview,
    }),
  );
}

function incomingSourceAuthority(pr, source, reviewOid, contextPath, directory = ".local") {
  const { prMeta } = incomingReview(pr, source, reviewOid, directory);
  // Preparation env files belong to the shell owner, including its quoting rules.
  execFileSync("bash", [
    "-c",
    `set -euo pipefail
source "$6/pr-meta.env"
[ "$PR_NUMBER" = "$2" ] && [ "$PR_HEAD_SHA" = "$3" ] && [ "$PR_HEAD" = "$5" ] || exit 1
source "$1"
[ "$PR_NUMBER" = "$2" ] && [ "$PR_HEAD_SHA_BEFORE" = "$3" ] && [ "$PR_HEAD" = "$5" ] || exit 1
[ "$PREP_BRANCH" = "pr-$2-prep" ] && [ "$PREP_REVIEW_MODE" = correction ] || exit 1
[ "$PREP_INCOMING_JSON_OID" = "$4" ]
[ -z "\${PREP_BASELINE_REFRESH_HEAD:-}\${PREP_BASELINE_REFRESH_OID:-}" ]`,
    "baseline-incoming-source",
    contextPath,
    String(pr),
    source,
    reviewOid,
    prMeta.headRefName,
    directory,
  ]);
}

async function incomingSourceSnapshot(pr, source, reviewOid) {
  if (present(bindingPath) || present(".local/review-transition.json")) {
    throw new Error("Incoming baseline admission requires an unbound preparation source.");
  }
  const authority = await captureAuthority();
  incomingSourceAuthority(pr, source, reviewOid, ".local/prep-context.env");
  git(["verify-commit", source]);
  process.stdout.write(
    Object.entries(authority)
      .map(([path, oid]) => `${path} ${oid}`)
      .join("\n"),
  );
}

async function proofInventory(archives) {
  const inventory = [];
  for (const archive of archives) {
    if (
      !/^\.local\/prep-evidence\.[A-Za-z0-9]+$/u.test(archive) ||
      !fs.lstatSync(archive).isDirectory()
    ) {
      throw new Error("Invalid retained proof directory.");
    }
    const names = fs.readdirSync(archive).toSorted();
    if (evidenceReplay.directories) {
      evidenceReplay.directories[archive] = names;
    }
    const entries = [];
    for (const name of names) {
      entries.push([name, await hash(readRegular(join(archive, name)))]);
    }
    inventory.push([archive, Object.fromEntries(entries)]);
  }
  return Object.fromEntries(inventory);
}

function requireProofMain(record, main) {
  if (!oidPattern.test(main)) {
    throw new Error("Missing private canonical proof-baseline checkpoint.");
  }
  git(["merge-base", "--is-ancestor", record.capturedMain, main]);
  git(["merge-base", "--is-ancestor", record.baselineHead, main]);
}

function proofHostedHead(pr, source, archive) {
  // Replay the publication owner's native receipt contract. prep.env alone
  // cannot advance the lease once baseline installation retires that file.
  return execFileSync(
    "/bin/bash",
    [
      "-c",
      `set -euo pipefail
source "$1/prepare-core.sh"
source "$1/push.sh"
pr_git() { "\${OPENCLAW_PR_GIT:-\${GIT_EXEC:-git}}" "$@"; }
source "$2/prep-context.env"
resolve_baseline_publication_target "$3" "$4" "$2"
printf '%s' "$PREP_PUBLICATION_LEASE_SHA"`,
      "baseline-proof-publication",
      dirname(fileURLToPath(import.meta.url)),
      archive,
      String(pr),
      source,
    ],
    { encoding: "utf8" },
  );
}

async function validateProofSource(
  record,
  scope,
  { requireSimplification = true, requireDocsUpdate = requireSimplification } = {},
) {
  const proof = record.proofSource;
  exactKeys(proof, [
    "sourceTree",
    "sourceReviewOid",
    "workflowSource",
    "workflowBinding",
    "expectedHostedHead",
    "continuation",
  ]);
  if (
    ![
      proof.sourceTree,
      proof.sourceReviewOid,
      proof.workflowSource,
      proof.workflowBinding,
      proof.expectedHostedHead,
    ].every((value) => oidPattern.test(value)) ||
    proof.sourceTree !== text("rev-parse", record.sourceHead + "^{tree}") ||
    (record.sourceAdmission && proof.continuation) ||
    proof.expectedHostedHead !==
      (record.sourceAdmission
        ? proofHostedHead(record.pr, record.sourceHead, record.archive)
        : record.incomingHead) ||
    (await hash(readRegular(join(record.archive, "baseline-source-review.json")))) !==
      proof.sourceReviewOid
  ) {
    throw new Error("Proof baseline source identity changed.");
  }
  const { prMeta, findings } = incomingReview(
    record.pr,
    record.incomingHead,
    record.incomingReviewOid,
    record.archive,
  );
  const review = JSON.parse(readRegular(join(record.archive, "baseline-source-review.json")));
  const authorization = validateCorrectionReview({
    review,
    prMeta: {
      ...prMeta,
      headRefOid: record.sourceHead,
      files: [...new Set([...prMeta.files.map((file) => file.path), ...scope])].map((path) => ({
        path,
      })),
    },
    findings,
    incoming: record.incomingHead,
    head: record.sourceHead,
    jsonOid: record.incomingReviewOid,
    incomingCopyOid: record.incomingReviewOid,
    forProof: true,
    requireSimplification,
    requireDocsUpdate,
    source: proof.workflowSource,
    workflowBinding: proof.workflowBinding,
    reviewOid: proof.sourceReviewOid,
  });
  if (authorization.expectedHostedHead !== proof.expectedHostedHead) {
    throw new Error("Proof source hosted lease changed.");
  }
  let context;
  if (proof.continuation) {
    const request = proof.continuation;
    if (
      request.pr !== record.pr ||
      request.head !== record.sourceHead ||
      request.tree !== proof.sourceTree ||
      request.incoming !== record.incomingHead ||
      request.review !== record.incomingReviewOid ||
      request.archive !== record.archive
    ) {
      throw new Error("Proof baseline continuation identity changed.");
    }
    context = baselineProofContinuation(
      request,
      record.capturedMain,
      record.baselineHead,
      record.archive,
    );
  } else {
    context = readRegular(join(record.archive, "prep-context.env"));
    execFileSync("bash", [
      "-c",
      'set -eu; source "$1"; [ "$PR_NUMBER" = "$2" ] && [ "$PREP_BRANCH" = "pr-$2-prep" ] && [ "$PREP_REVIEW_MODE" = correction ] && [ "$PR_HEAD_SHA_BEFORE" = "$3" ] && [ "$PREP_INCOMING_JSON_OID" = "$4" ] && [ "$PR_HEAD" = "$5" ] && [ "${PREP_BASELINE_REFRESH_HEAD:-}" = "$6" ] && [ "${PREP_BASELINE_REFRESH_OID:-}" = "$7" ]',
      "proof-baseline-context",
      join(record.archive, "prep-context.env"),
      String(record.pr),
      record.incomingHead,
      record.incomingReviewOid,
      prMeta.headRefName,
      record.sourceAdmission?.predecessorHead ?? "",
      record.sourceAdmission?.predecessorBinding ?? "",
    ]);
    const commits = text(
      "rev-list",
      record.incomingHead + ".." + record.sourceHead,
      "^" + record.baselineHead,
    );
    for (const commit of commits.split("\n").filter(Boolean)) {
      git(["verify-commit", commit]);
    }
  }
  return context;
}

async function completedProof(
  pr,
  source,
  baseline,
  sourceTree,
  sourceReviewOid,
  continuationJson,
  main,
  coauthorsJson,
  predecessorJson,
) {
  const anchor = text("rev-parse", "HEAD");
  const binding = { ...(await bindingAt(anchor)), anchor };
  const { record } = binding;
  const request = JSON.parse(continuationJson);
  const selected = record.proofSource?.continuation;
  const predecessor = JSON.parse(predecessorJson);
  if (
    record.version !== 2 ||
    record.pr !== pr ||
    record.sourceHead !== source ||
    record.baselineHead !== baseline ||
    record.proofSource.sourceTree !== sourceTree ||
    record.proofSource.sourceReviewOid !== sourceReviewOid ||
    JSON.stringify(record.coauthors ?? []) !== coauthorsJson ||
    (predecessor === null
      ? record.sourceAdmission !== undefined
      : record.sourceAdmission?.predecessorHead !== predecessor.head ||
        record.sourceAdmission?.predecessorBinding !== predecessor.binding) ||
    (request === null
      ? selected !== null
      : !selected ||
        request.incoming !== selected.incoming ||
        request.review !== selected.review ||
        request.receipt !== selected.receipt ||
        request.receiptOid !== selected.receiptOid)
  ) {
    throw new Error("Completed baseline differs from the selected proof operation.");
  }
  requireProofMain(record, main);
  const retained = await retainedAuthority(binding);
  if (!readRegular(".local/prep-context.env").equals(retained.boundContext)) {
    throw new Error("Completed proof baseline context changed.");
  }
  for (const name of ["correction-review.json", "correction-incoming-review.json"]) {
    if (!present(".local/" + name)) {
      continue;
    }
    if (name === "correction-incoming-review.json") {
      if ((await hash(readRegular(".local/" + name))) !== record.incomingReviewOid) {
        throw new Error("Fresh candidate incoming review changed.");
      }
    } else {
      const review = JSON.parse(readRegular(".local/" + name));
      if (
        review.pr?.number !== pr ||
        review.pr?.headSha !== anchor ||
        review.correction?.incomingHeadSha !== record.incomingHead ||
        review.correction?.incomingReviewJsonOid !== record.incomingReviewOid
      ) {
        throw new Error("Fresh candidate review belongs to another operation.");
      }
    }
  }
  process.stdout.write(
    Object.entries(await captureAuthority())
      .map(([path, oid]) => `${path} ${oid}`)
      .join("\n"),
  );
}

async function prepareProofSource(
  pr,
  source,
  baseline,
  main,
  archive,
  reviewPath,
  reviewOid,
  workflowSource,
  workflowBinding,
  continuationJson,
  predecessorJson,
) {
  const predecessor = JSON.parse(predecessorJson);
  if (present(bindingPath) !== Boolean(predecessor) || present(".local/review-transition.json")) {
    throw new Error(
      "Proof baseline admission requires its exact predecessor selection and no retained transition.",
    );
  }
  const bytes = readRegular(reviewPath);
  if (!oidPattern.test(reviewOid) || (await hash(bytes)) !== reviewOid) {
    throw new Error("Selected proof source review changed.");
  }
  fs.writeFileSync(join(archive, "baseline-source-review.json"), bytes, {
    flag: "wx",
    mode: 0o600,
  });
  const meta = JSON.parse(readRegular(".local/pr-meta.json"));
  const incomingReviewOid = await hash(readRegular(".local/review.json"));
  const identities = JSON.parse(continuationJson);
  const continuation =
    identities === null
      ? null
      : baselineProofContinuationRequest(
          pr,
          source,
          text("rev-parse", source + "^{tree}"),
          meta.headRefOid,
          incomingReviewOid,
          identities.receipt,
          identities.receiptOid,
          archive,
        );
  if (
    identities &&
    (identities.incoming !== meta.headRefOid ||
      identities.review !== incomingReviewOid ||
      identities.tree !== text("rev-parse", source + "^{tree}"))
  ) {
    throw new Error("Selected proof continuation identity changed.");
  }
  const proofSource = {
    sourceTree: text("rev-parse", source + "^{tree}"),
    sourceReviewOid: reviewOid,
    workflowSource,
    workflowBinding,
    expectedHostedHead: predecessor ? proofHostedHead(pr, source, archive) : meta.headRefOid,
    continuation,
  };
  const authority = await captureAuthority();
  // Reconstructed product and fixup scope excludes main changes already
  // admitted by the predecessor; those changes do not belong to this review.
  const scope = (
    await baselineRefreshCandidate({
      pr,
      incoming: meta.headRefOid,
      incomingReviewOid,
      head: source,
      anchor: predecessor?.head,
      bindingOid: predecessor?.binding,
      main,
    })
  ).paths;
  await validateProofSource(
    {
      pr,
      sourceHead: source,
      baselineHead: baseline,
      capturedMain: main,
      archive,
      incomingHead: meta.headRefOid,
      incomingReviewOid,
      proofSource,
      ...(predecessor
        ? {
            sourceAdmission: {
              predecessorHead: predecessor.head,
              predecessorBinding: predecessor.binding,
            },
          }
        : {}),
    },
    scope,
  );
  git(["verify-commit", source]);
  git(["merge-base", "--is-ancestor", baseline, main]);
  process.stdout.write(
    JSON.stringify({
      proofSource,
      snapshot: Object.entries(authority)
        .map(([path, oid]) => path + " " + oid)
        .join("\n"),
    }),
  );
}

async function retainedAuthority(binding, metadataDirectory = ".local") {
  const { record, oid } = binding;
  exactKeys(record.authority, authorityPaths);
  if (!fs.lstatSync(record.archive).isDirectory()) {
    throw new Error("Invalid retained preparation directory.");
  }
  const retained = (path) => readRegular(join(record.archive, path.slice(".local/".length)));
  const context = retained(".local/prep-context.env");
  const admission = record.sourceAdmission;
  let predecessor;
  let prior;
  if (Object.hasOwn(record, "sourceAdmission")) {
    exactKeys(admission, [
      "predecessorHead",
      "predecessorBinding",
      "sourceReviewOid",
      "sourceTree",
      "evidence",
    ]);
    if (
      ![
        admission.predecessorHead,
        admission.predecessorBinding,
        admission.sourceReviewOid,
        admission.sourceTree,
      ].every((value) => oidPattern.test(value)) ||
      admission.predecessorBinding !== record.authority[bindingPath] ||
      admission.sourceReviewOid !==
        (record.version === 2
          ? record.proofSource.sourceReviewOid
          : record.authority[".local/correction-review.json"]) ||
      admission.sourceTree !== text("rev-parse", `${record.sourceHead}^{tree}`)
    ) {
      throw new Error("Successor source admission identity changed.");
    }
    git(["merge-base", "--is-ancestor", admission.predecessorHead, record.sourceHead]);
    predecessor = {
      ...(await bindingAt(admission.predecessorHead, retained(bindingPath))),
      anchor: admission.predecessorHead,
    };
    if (
      predecessor.oid !== admission.predecessorBinding ||
      predecessor.record.pr !== record.pr ||
      predecessor.record.incomingHead !== record.incomingHead ||
      predecessor.record.incomingReviewOid !== record.incomingReviewOid
    ) {
      throw new Error("Successor predecessor authority changed.");
    }
    // A proof successor inventories the original incoming metadata beside its
    // predecessor. Later continuation must replay that parent, not live metadata.
    prior = await retainedAuthority(
      predecessor,
      record.version === 2 ? record.archive : metadataDirectory,
    );
    if (!context.equals(prior.boundContext)) {
      throw new Error("Successor source context does not retain its predecessor binding.");
    }
    const inventory = await proofInventory([...prior.archives, record.archive]);
    if (JSON.stringify(inventory) !== JSON.stringify(admission.evidence)) {
      throw new Error("Retained successor proof changed.");
    }
  }
  for (const path of authorityPaths) {
    const expected = record.authority[path];
    if (path === bindingPath) {
      if (expected !== "absent" && !admission) {
        throw new Error("Nested baseline refresh requires separate source admission.");
      }
      continue;
    }
    if (!["absent"].includes(expected) && !oidPattern.test(expected)) {
      throw new Error("Invalid retained authority object ID.");
    }
    if (expected === "absent" && publicationNames.includes(path.slice(".local/".length))) {
      const archived = join(record.archive, path.slice(".local/".length));
      if (present(archived)) {
        throw new Error(`Unexpected retained publication evidence: ${archived}`);
      }
      if (evidenceReplay.files) {
        evidenceReplay.files[archived] = null;
      }
    }
    if ([".local/pr-meta.json", ".local/pr-meta.env", ".local/review.json"].includes(path)) {
      if (
        (await hash(
          record.version === 2
            ? retained(path)
            : readRegular(join(metadataDirectory, path.slice(".local/".length))),
        )) !== expected
      ) {
        throw new Error(`Incoming authority changed: ${path}`);
      }
    } else if (expected !== "absent" && (await hash(retained(path))) !== expected) {
      throw new Error(`Retained preparation authority changed: ${path}`);
    }
  }
  const meta = JSON.parse(
    record.version === 2
      ? retained(".local/pr-meta.json")
      : readRegular(join(metadataDirectory, "pr-meta.json")),
  );
  const incoming = JSON.parse(
    record.version === 2
      ? retained(".local/review.json")
      : readRegular(join(metadataDirectory, "review.json")),
  );
  const required = incoming.findings.filter((finding) =>
    ["BLOCKER", "IMPORTANT"].includes(finding.severity),
  );
  const scope = new Set([
    ...meta.files.map((file) => file.path),
    ...(predecessor
      ? [...prior.scope, ...paths(predecessor.anchor, record.sourceHead)]
      : paths(record.incomingHead, record.sourceHead)),
  ]);
  let proofContext;
  if (record.version === 2) {
    proofContext = await validateProofSource(record, scope, { requireSimplification: false });
  } else if (record.incomingSource) {
    incomingSourceAuthority(
      record.pr,
      record.sourceHead,
      record.incomingReviewOid,
      join(record.archive, "prep-context.env"),
      metadataDirectory,
    );
  } else {
    const review = JSON.parse(retained(".local/correction-review.json"));
    const violations = validateReviewArtifacts({
      review,
      requireSimplification: false,
      requireDocsUpdate: false,
      prMeta: {
        ...meta,
        headRefOid: record.sourceHead,
        files: [...scope].map((path) => ({ path })),
      },
    });
    if (
      violations.length ||
      review.recommendation !== "READY FOR /prepare-pr" ||
      meta.number !== record.pr ||
      meta.headRefOid !== record.incomingHead ||
      record.authority[".local/review.json"] !== record.incomingReviewOid ||
      incoming.recommendation !== "NEEDS WORK" ||
      !required.length ||
      review.correction?.incomingHeadSha !== record.incomingHead ||
      review.correction?.incomingReviewJsonOid !== record.incomingReviewOid ||
      record.authority[".local/correction-incoming-review.json"] !== record.incomingReviewOid ||
      review.correction.resolvedFindings?.length !== required.length ||
      !required.every(({ id }) =>
        review.correction.resolvedFindings.some(
          (item) => item.id === id && item.resolution?.trim(),
        ),
      )
    ) {
      throw new Error(
        `Retained correction review does not authorize its source. ${violations.join("; ")}`,
      );
    }
  }
  if (!admission && /^PREP_BASELINE_REFRESH_(?:HEAD|OID)=/mu.test(decoder.decode(context))) {
    throw new Error("Source context is already baseline-bound.");
  }
  return {
    context,
    scope: [
      ...new Set([
        ...binding.paths,
        ...(prior ? [...prior.scope, ...paths(predecessor.anchor, record.sourceHead)] : []),
      ]),
    ],
    archives: [...(prior?.archives ?? []), record.archive],
    boundContext: Buffer.concat([
      admission
        ? Buffer.from(
            decoder
              .decode(context)
              .replace(/^PREP_BASELINE_REFRESH_(?:HEAD|OID)=[a-f0-9]{40}\n/gmu, ""),
          )
        : (proofContext ?? context),
      Buffer.from(
        `\nPREP_BASELINE_REFRESH_OID=${oid}\nPREP_BASELINE_REFRESH_HEAD=${binding.anchor}\n`,
      ),
    ]),
  };
}

function atomicWrite(path, bytes) {
  const pending = `${path}.${process.pid}.pending`;
  fs.writeFileSync(pending, bytes, { flag: "wx", mode: 0o600 });
  fs.renameSync(pending, path);
}

function workspace(source, ownedPaths) {
  const foreign = (names) =>
    names
      .split("\0")
      .filter(
        (path) =>
          path && path !== ".local" && !path.startsWith(".local/") && !ownedPaths.includes(path),
      );
  return {
    index: digest(git(["ls-files", "--stage", "-v", "-z"])),
    // Source-index reconstruction must not change the identity of a target-only
    // file. The transition-state owner reads exact bytes/modes without Git filters.
    work: digest(JSON.stringify(ownedPaths.map((path) => [path, worktreeEntry(path) ?? null]))),
    foreign: JSON.stringify([
      foreign(
        decoder.decode(
          git(["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", source, "--"]),
        ),
      ),
      foreign(decoder.decode(git(["ls-files", "--others", "--exclude-standard", "-z"]))),
    ]),
  };
}

function checkPrepared(facts, pr, source, anchor, branch, root, lockRef, lockOid, restoring) {
  if (
    JSON.stringify(facts.identity) !==
    JSON.stringify([pr, source, anchor, branch, root, lockRef, lockOid])
  ) {
    throw new Error("Prepared transition identity changed.");
  }
  for (const [path, expected] of Object.entries(facts.files)) {
    const actual = present(path) ? digest(readRegular(path)) : null;
    if (actual !== expected) {
      throw new Error("Preparation evidence changed after replay: " + path);
    }
  }
  for (const [path, names] of Object.entries(facts.directories)) {
    if (
      !fs.lstatSync(path).isDirectory() ||
      JSON.stringify(fs.readdirSync(path).toSorted()) !== JSON.stringify(names)
    ) {
      throw new Error("Retained proof inventory changed after replay.");
    }
  }
  const current = workspace(source, facts.paths);
  if (
    (current.index !== facts.workspace.index &&
      (!restoring || current.index !== facts.sourceIndex)) ||
    current.work !== facts.workspace.work ||
    current.foreign !== facts.workspace.foreign
  ) {
    throw new Error("Preparation worktree changed after replay.");
  }
  // No signature verification, tree materialization or review recursion follows
  // this local check. It is consumed immediately by the owning side effect.
  requireOperationOwner(pr, root, lockRef, lockOid);
  requireCheckout(source, anchor, branch, facts.cwd, facts.gitDir);
}

async function transition(command, pr, source, anchor, branch, root, lockRef, lockOid, main) {
  const identity = [pr, source, anchor, branch, root, lockRef, lockOid];
  if (command !== "validate-transition") {
    const facts = JSON.parse(fs.readFileSync(0, "utf8"));
    const check = () => checkPrepared(facts, ...identity, command === "restore-transition");
    check();
    if (command === "install-transition") {
      for (const [path, encoded] of [
        [bindingPath, facts.binding],
        [".local/prep-context.env", facts.context],
        ...Object.entries(facts.publication),
      ]) {
        const bytes = Buffer.from(encoded, "base64");
        if (facts.files[path] !== digest(bytes)) {
          check();
          atomicWrite(path, bytes);
          facts.files[path] = digest(bytes);
        }
      }
      const record = JSON.parse(Buffer.from(facts.binding, "base64"));
      for (const name of [
        ...retiredNames,
        ...(record.proofSource?.continuation ? publicationNames : []),
      ]) {
        const path = `.local/${name}`;
        check();
        fs.rmSync(path, { force: true });
        facts.files[path] = null;
      }
      check();
      process.stdout.write(JSON.stringify(facts));
    }
    return;
  }

  const cwd = fs.realpathSync(".");
  const gitDir = text("rev-parse", "--absolute-git-dir");
  const ownedPaths = paths(source, anchor);
  const work = workspace(source, ownedPaths);
  evidenceReplay.files = {};
  evidenceReplay.directories = {};
  const journal = JSON.parse(readRegular(".local/review-transition.json"));
  exactKeys(journal, ["version", "pr", "source", "target", "mode", "branch", "binding"]);
  if (
    journal.version !== 1 ||
    journal.pr !== pr ||
    journal.source !== source ||
    journal.target !== anchor ||
    journal.mode !== "prep" ||
    journal.branch !== branch ||
    typeof journal.binding !== "string"
  ) {
    throw new Error("Baseline transition journal changed.");
  }
  const bytes = Buffer.from(journal.binding, "base64");
  if (bytes.toString("base64") !== journal.binding) {
    throw new Error("Invalid retained baseline binding bytes.");
  }
  const binding = { ...(await bindingAt(anchor, bytes)), anchor };
  const { record } = binding;
  if (record.pr !== pr || record.sourceHead !== source || branch !== `pr-${pr}-prep`) {
    throw new Error("Baseline transition source or preparation branch changed.");
  }
  if (record.version === 2) {
    requireProofMain(record, main);
  }
  const { context, boundContext } = await retainedAuthority(binding);
  const currentContext = readRegular(".local/prep-context.env");
  if (!currentContext.equals(context) && !currentContext.equals(boundContext)) {
    throw new Error("Preparation context changed during baseline transition.");
  }
  if (record.sourceAdmission && !present(bindingPath)) {
    throw new Error("Successor transition lost its predecessor binding.");
  }
  if (
    present(bindingPath) &&
    !readRegular(bindingPath).equals(binding.bytes) &&
    (!record.sourceAdmission ||
      (await hash(readRegular(bindingPath))) !== record.sourceAdmission.predecessorBinding)
  ) {
    throw new Error("Baseline transition binding changed.");
  }
  for (const name of [...retiredNames, ...publicationNames]) {
    const path = `.local/${name}`;
    if (
      fs.lstatSync(path, { throwIfNoEntry: false }) &&
      !readRegular(path).equals(readRegular(join(record.archive, name)))
    ) {
      throw new Error(`Active evidence changed during baseline transition: ${path}`);
    }
  }
  // Publication records still describe the hosted branch after a local baseline
  // change. Restore exact source receipts if an older interrupted transition
  // retired them, while reviews and gates remain candidate-specific.
  const publication = Object.fromEntries(
    publicationNames.flatMap((name) => {
      const path = `.local/${name}`;
      return record.authority[path] === "absent" || record.proofSource?.continuation
        ? []
        : [[path, readRegular(join(record.archive, name)).toString("base64")]];
    }),
  );

  const files = evidenceReplay.files;
  const directories = evidenceReplay.directories;
  evidenceReplay.files = undefined;
  evidenceReplay.directories = undefined;
  for (const path of [...authorityPaths, ...retiredNames.map((name) => `.local/${name}`)]) {
    const value = present(path) ? digest(readRegular(path)) : null;
    if (Object.hasOwn(files, path) && files[path] !== value) {
      throw new Error("Preparation evidence changed during replay: " + path);
    }
    files[path] = value;
  }
  const sourceIndex = digest(
    Buffer.from(
      [...tree(source)]
        .map(([path, value]) => `H ${value.mode} ${value.oid} 0\t${path}\0`)
        .join(""),
    ),
  );
  const facts = {
    identity,
    cwd,
    gitDir,
    files,
    directories,
    workspace: work,
    sourceIndex,
    paths: ownedPaths,
    binding: bytes.toString("base64"),
    context: boundContext.toString("base64"),
    publication,
  };
  checkPrepared(facts, ...identity, false);
  process.stdout.write(JSON.stringify(facts));
}

async function checkSource(
  pr,
  source,
  cwd,
  root,
  lockRef,
  lockOid,
  suppliedSnapshot,
  suppliedGitDir,
) {
  const snapshot = (suppliedSnapshot ?? fs.readFileSync(0, "utf8")).trim().split("\n");
  for (const line of snapshot) {
    const [path, expected] = line.split(" ");
    if (
      !authorityPaths.includes(path) ||
      (present(path) ? await hash(readRegular(path)) : "absent") !== expected
    ) {
      throw new Error("Correction review authority changed during admission.");
    }
  }
  git(["diff", "--quiet"]);
  git(["diff", "--cached", "--quiet"]);
  if (text("ls-files", "--others", "--exclude-standard", "-z")) {
    throw new Error("Untracked source blocks baseline admission.");
  }
  requireOperationOwner(pr, root, lockRef, lockOid);
  requireCheckout(
    source,
    source,
    `pr-${pr}-prep`,
    cwd,
    suppliedGitDir ?? text("rev-parse", "--absolute-git-dir"),
  );
}

export async function baselineRefreshCandidate({
  pr,
  incoming,
  incomingReviewOid,
  head,
  anchor,
  bindingOid,
  main,
  localPreflight = false,
}) {
  if (!anchor && !bindingOid) {
    if (present(bindingPath)) {
      throw new Error("Unbound baseline refresh evidence; retain and reconcile preparation.");
    }
    return { paths: paths(incoming, head, false), baselineHead: null };
  }
  const binding = await bindingAt(anchor);
  if (
    binding.oid !== bindingOid ||
    (await hash(readRegular(bindingPath))) !== bindingOid ||
    binding.record.pr !== pr ||
    binding.record.incomingHead !== incoming ||
    binding.record.incomingReviewOid !== incomingReviewOid
  ) {
    throw new Error("Baseline refresh authority changed.");
  }
  // The read-only merge preflight runs before private main acquisition. Its
  // later authoritative review repeats this check after native worktree entry.
  if (binding.record.version === 2 && !localPreflight) {
    requireProofMain(binding.record, main);
  }
  const retained = await retainedAuthority({ ...binding, anchor });
  git(["merge-base", "--is-ancestor", anchor, head]);
  return {
    paths: [...retained.scope, ...paths(anchor, head)],
    baselineHead: binding.record.baselineHead,
    pendingFindings:
      binding.record.version === 2
        ? JSON.parse(
            readRegular(join(binding.record.archive, "baseline-source-review.json")),
          ).findings.filter(({ severity }) => severity === "IMPORTANT")
        : [],
  };
}

function additionalCoauthors(value) {
  if (!Array.isArray(value)) {
    throw new Error("Expected a JSON array of co-authors in Name <email> format.");
  }
  const seen = new Set();
  return value.filter((identity) => {
    const match =
      typeof identity === "string" &&
      /^([^\p{Cc}\p{Zl}\p{Zp}<>]+) <([^<>\s@\p{Cc}\p{Zl}\p{Zp}]+@[^<>\s@\p{Cc}\p{Zl}\p{Zp}]+)>$/u.exec(
        identity,
      );
    if (!match || match[1] !== match[1].trim()) {
      throw new Error(
        "Invalid co-author: expected one Name <email> without control or line separators.",
      );
    }
    const email = match[2].toLowerCase();
    if (seen.has(email)) {
      return false;
    }
    seen.add(email);
    return true;
  });
}

function sourceCoauthors(source) {
  // Git owns trailer parsing/unfolding; this read-only format cannot execute
  // configured trailer commands. Copy only source credit, never binding markers.
  const coauthors = decoder
    .decode(
      git([
        "-c",
        "trailer.separators=:",
        "-c",
        "trailer.co-authored-by.key=Co-authored-by",
        "show",
        "-s",
        "--no-show-signature",
        "--no-notes",
        "--no-color",
        "--no-decorate",
        "--encoding=UTF-8",
        "--format=%(trailers:key=Co-authored-by,only,unfold)",
        source,
      ]),
    )
    .split("\n")
    .filter(Boolean);
  if (coauthors.some((line) => !/^Co-authored-by: [^\p{Cc}\p{Zl}\p{Zp}]+$/u.test(line))) {
    throw new Error(
      "Cannot preserve source co-author credit containing control or line separators.",
    );
  }
  return coauthors;
}

function baselineCoauthors(source, requested) {
  const coauthors = sourceCoauthors(source);
  const emails = new Set(coauthors.map((line) => /<([^<>]+)>$/u.exec(line)?.[1].toLowerCase()));
  for (const identity of requested) {
    const email = /<([^<>]+)>$/u.exec(identity)[1].toLowerCase();
    if (!emails.has(email)) {
      coauthors.push("Co-authored-by: " + identity);
      emails.add(email);
    }
  }
  return coauthors;
}

function gitCommitUtf8(bytes) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte < 0x80) {
      continue;
    }
    const width = byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
    const sequence = bytes.subarray(i, i + width);
    if (isUtf8(sequence) && !/\p{Noncharacter_Code_Point}/u.test(sequence.toString())) {
      i += width - 1;
      continue;
    }
    parts.push(bytes.subarray(start, i), Buffer.from(String.fromCharCode(byte)));
    start = i + 1;
  }
  return start === 0 ? bytes : Buffer.concat([...parts, bytes.subarray(start)]);
}

async function baselineSigningPayload(treeOid, source, baseline, message) {
  if (text("cat-file", "-t", baseline) !== "commit") {
    throw new Error("Baseline parent must be a commit object.");
  }
  const author = git(["var", "GIT_AUTHOR_IDENT"]);
  const env = { ...process.env };
  if (!env.GIT_AUTHOR_DATE && !env.GIT_COMMITTER_DATE) {
    env.GIT_COMMITTER_DATE = author.subarray(author.lastIndexOf("> ") + 2, -1).toString("ascii");
  }
  const committer = git(["var", "GIT_COMMITTER_IDENT"], { env });
  delete env.GIT_CONFIG;
  const encoding = decoder
    .decode(git(["config", "--default", "UTF-8", "--get", "i18n.commitEncoding"], { env }))
    .slice(0, -1);
  if (/[\r\n]/u.test(encoding)) {
    throw new Error("Expected a single commit encoding header.");
  }
  const encodingHeader = /^utf-?8$/iu.test(encoding) ? "" : `encoding ${encoding}\n`;
  const bytes = Buffer.concat([
    Buffer.from(`tree ${treeOid}\nparent ${source}\nparent ${baseline}\nauthor `),
    author,
    Buffer.from("committer "),
    committer,
    Buffer.from(`${encodingHeader}\n${message}`),
  ]);
  const payload = encodingHeader ? bytes : gitCommitUtf8(bytes);
  const oid = decoder
    .decode(await gitWithInput(["hash-object", "-t", "commit", "--stdin"], payload))
    .trim();
  if (!oidPattern.test(oid)) {
    throw new Error("Invalid unsigned baseline commit identity.");
  }
  return payload;
}

async function create(
  pr,
  source,
  baseline,
  main,
  archive,
  snapshot,
  manifestPath,
  successor,
  signer,
  proofSource,
  requestedCoauthors = [],
) {
  const coauthors = additionalCoauthors(requestedCoauthors);
  if (
    ![source, baseline, main].every((value) => oidPattern.test(value)) ||
    (!successor && present(bindingPath))
  ) {
    throw new Error("Invalid or already bound baseline refresh source.");
  }
  git(["verify-commit", source]);
  git(["merge-base", "--is-ancestor", baseline, main]);
  const authority = Object.fromEntries(
    snapshot
      .trim()
      .split("\n")
      .map((line) => line.split(" ")),
  );
  let sourceAdmission;
  if (successor) {
    const [predecessorHead, predecessorBinding, sourceReviewOid, sourceTree] = successor;
    const predecessor = { ...(await bindingAt(predecessorHead)), anchor: predecessorHead };
    const prior = await retainedAuthority(predecessor);
    if (
      predecessor.oid !== predecessorBinding ||
      authority[bindingPath] !== predecessorBinding ||
      (proofSource ? proofSource.sourceReviewOid : authority[".local/correction-review.json"]) !==
        sourceReviewOid ||
      text("rev-parse", `${source}^{tree}`) !== sourceTree ||
      !readRegular(".local/prep-context.env").equals(prior.boundContext)
    ) {
      throw new Error("Successor admission does not match its exact source authority.");
    }
    git(["merge-base", "--is-ancestor", predecessorHead, source]);
    sourceAdmission = {
      predecessorHead,
      predecessorBinding,
      sourceReviewOid,
      sourceTree,
      evidence: await proofInventory([...prior.archives, archive]),
    };
  }
  const prMeta = JSON.parse(readRegular(".local/pr-meta.json"));
  const incomingSource = !proofSource && !successor && source === prMeta.headRefOid;
  if (incomingSource) {
    incomingSourceAuthority(
      pr,
      source,
      authority[".local/review.json"],
      join(archive, "prep-context.env"),
    );
  }
  const manifest = manifestPath ? JSON.parse(readRegular(manifestPath)) : undefined;
  if (manifestPath) {
    exactKeys(manifest, ["version", "pr", "sourceHead", "baselineHead", "forkBase", "resolutions"]);
    if (
      manifest.version !== 1 ||
      manifest.pr !== pr ||
      manifest.sourceHead !== source ||
      manifest.baselineHead !== baseline ||
      manifest.forkBase !== text("merge-base", "--all", source, baseline)
    ) {
      throw new Error("Conflict manifest does not bind this refresh.");
    }
  }
  const replay = await materialize(source, baseline, manifest?.resolutions ?? [], manifestPath);
  const record = {
    version: proofSource ? 2 : 1,
    ...(proofSource ? { purpose: "proof", proofSource } : {}),
    ...(coauthors.length ? { coauthors } : {}),
    pr,
    sourceHead: source,
    baselineHead: baseline,
    capturedMain: main,
    forkBase: replay.forkBase,
    tree: replay.tree,
    incomingHead: prMeta.headRefOid,
    incomingReviewOid: authority[".local/review.json"],
    archive,
    authority,
    resolutions: replay.resolutions,
    ...(sourceAdmission ? { sourceAdmission } : {}),
    ...(incomingSource ? { incomingSource: true } : {}),
  };
  const bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`);
  const oid = await hash(bytes);
  const message = [
    "fix: refresh the reviewed correction baseline",
    "",
    `Baseline-Refresh: ${oid}`,
    ...baselineCoauthors(source, coauthors),
    "",
  ].join("\n");
  if (signer) {
    if (!/^(?:SHA256:[A-Za-z0-9+/]{43}|[A-F0-9]{40,64})$/u.test(signer)) {
      throw new Error("Expected the signing key fingerprint, not a key path or signer label.");
    }
    const payload = await baselineSigningPayload(replay.tree, source, baseline, message);
    process.stdout.write(
      JSON.stringify({
        version: 1,
        pr,
        signer,
        binding: bytes.toString("base64"),
        unsignedCommit: payload.toString("base64"),
        evidence: await proofInventory(
          sourceAdmission ? Object.keys(sourceAdmission.evidence) : [archive],
        ),
        cwd: fs.realpathSync("."),
        gitDir: text("rev-parse", "--absolute-git-dir"),
      }),
    );
    return;
  }
  const anchor = decoder
    .decode(
      await gitWithInput(["commit-tree", "-S", replay.tree, "-p", source, "-p", baseline], message),
    )
    .trim();
  await retainedAuthority({ ...(await bindingAt(anchor, bytes)), anchor });
  process.stdout.write(
    `${JSON.stringify({ target: anchor, binding: bytes.toString("base64"), resolutions: replay.resolutions })}\n`,
  );
}

async function readSigningRequest(pr, oid) {
  if (!oidPattern.test(oid)) {
    throw new Error("Invalid signing request identity.");
  }
  const bytes = readRegular(signingRequestPath(oid));
  if ((await hash(bytes)) !== oid) {
    throw new Error("Signing request changed; retain the exact request and signed response.");
  }
  const request = JSON.parse(bytes);
  exactKeys(request, [
    "version",
    "pr",
    "signer",
    "binding",
    "unsignedCommit",
    "evidence",
    "cwd",
    "gitDir",
  ]);
  if (
    request.version !== 1 ||
    request.pr !== pr ||
    request.cwd !== fs.realpathSync(".") ||
    request.gitDir !== text("rev-parse", "--absolute-git-dir")
  ) {
    throw new Error("Signing request repository or checkout changed.");
  }
  return request;
}

function unsignedCommit(bytes) {
  // Remove only Git's signature header, preserving all other bytes, including
  // identities, dates, parent order and the message's trailing newline.
  const separator = bytes.indexOf("\n\n");
  if (separator < 0) {
    throw new Error("Invalid signed commit headers.");
  }
  const headers = decoder.decode(bytes.subarray(0, separator)).split("\n");
  const result = [];
  let signatures = 0;
  for (let i = 0; i < headers.length; i++) {
    if (headers[i].startsWith("gpgsig ")) {
      signatures++;
      while (headers[i + 1]?.startsWith(" ")) {
        i++;
      }
    } else {
      result.push(headers[i]);
    }
  }
  if (signatures !== 1) {
    throw new Error("Expected one complete Git commit signature.");
  }
  return Buffer.concat([Buffer.from(result.join("\n")), bytes.subarray(separator)]);
}

async function continueSigning(pr, oid, commitPath) {
  evidenceReplay.files = {};
  evidenceReplay.directories = {};
  const request = await readSigningRequest(pr, oid);
  if (JSON.parse(Buffer.from(request.binding, "base64")).version === 2) {
    throw new Error("Proof baseline signing continuation is unsupported.");
  }
  const signed = readRegular(commitPath);
  if (!unsignedCommit(signed).equals(Buffer.from(request.unsignedCommit, "base64"))) {
    throw new Error("Signed commit payload differs from the exact requested bytes.");
  }
  // Import only a dangling complete object. No ref or preparation authority can
  // change until signature, retained proof and fresh live authority all pass.
  const target = decoder
    .decode(await gitWithInput(["hash-object", "-t", "commit", "-w", "--stdin"], signed))
    .trim();
  git(["verify-commit", target]);
  if (text("show", "-s", "--format=%GF", target) !== request.signer) {
    throw new Error("Signed commit does not match the requested signing key.");
  }
  const binding = {
    ...(await bindingAt(target, Buffer.from(request.binding, "base64"))),
    anchor: target,
  };
  if (binding.record.version === 2) {
    throw new Error("Proof baseline signing continuation is unsupported.");
  }
  const retained = await retainedAuthority(binding);
  if (
    binding.record.pr !== pr ||
    JSON.stringify(await proofInventory(retained.archives)) !== JSON.stringify(request.evidence)
  ) {
    throw new Error("Signing request retained evidence changed.");
  }
  const source = binding.record.sourceHead;
  let state = "source";
  if (present(".local/review-transition.json")) {
    const journal = JSON.parse(readRegular(".local/review-transition.json"));
    if (
      journal.pr !== pr ||
      journal.source !== source ||
      journal.target !== target ||
      journal.mode !== "prep" ||
      journal.branch !== `pr-${pr}-prep` ||
      journal.binding !== request.binding
    ) {
      throw new Error("Signing continuation conflicts with the retained transition.");
    }
    state = "transition";
  } else if (text("rev-parse", "HEAD") === target) {
    if (
      !readRegular(bindingPath).equals(binding.bytes) ||
      !readRegular(".local/prep-context.env").equals(retained.boundContext)
    ) {
      throw new Error("Completed signing continuation lost its exact authority.");
    }
    state = "complete";
  }
  const snapshot = Object.entries(await captureAuthority())
    .map(([path, blobOid]) => `${path} ${blobOid}`)
    .join("\n");
  if (
    state === "source" &&
    snapshot !==
      authorityPaths.map((path) => `${path} ${binding.record.authority[path]}`).join("\n")
  ) {
    throw new Error("Correction review authority changed while awaiting signature.");
  }
  const files = evidenceReplay.files;
  const directories = evidenceReplay.directories;
  evidenceReplay.files = undefined;
  evidenceReplay.directories = undefined;
  process.stdout.write(
    JSON.stringify({
      target,
      source,
      binding: request.binding,
      state,
      snapshot,
      cwd: request.cwd,
      gitDir: request.gitDir,
      files,
      directories,
      resolutions: binding.record.resolutions,
    }),
  );
}

async function checkSigning(pr, root, lockRef, lockOid) {
  const facts = JSON.parse(fs.readFileSync(0, "utf8"));
  for (const [path, expected] of Object.entries(facts.files)) {
    if ((present(path) ? digest(readRegular(path)) : null) !== expected) {
      throw new Error("Signing evidence changed after replay.");
    }
  }
  for (const [path, names] of Object.entries(facts.directories)) {
    if (JSON.stringify(fs.readdirSync(path).toSorted()) !== JSON.stringify(names)) {
      throw new Error("Signing evidence inventory changed after replay.");
    }
  }
  if (facts.state === "transition") {
    requireOperationOwner(pr, root, lockRef, lockOid);
    requireCheckout(facts.source, facts.target, `pr-${pr}-prep`, facts.cwd, facts.gitDir);
  } else {
    await checkSource(
      pr,
      facts.state === "complete" ? facts.target : facts.source,
      facts.cwd,
      root,
      lockRef,
      lockOid,
      facts.snapshot,
      facts.gitDir,
    );
  }
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  try {
    const [command, ...args] = process.argv.slice(2);
    if (command === "coauthors" && args.length === 1) {
      process.stdout.write(
        JSON.stringify(additionalCoauthors(JSON.parse(decoder.decode(readRegular(args[0]))))),
      );
    } else if (command === "continuation-baseline" && args.length === 8) {
      process.stdout.write(await continuationBaseline(Number(args[0]), ...args.slice(1)));
    } else if (command === "publication-lineage" && args.length === 5) {
      await publicationLineage(Number(args[0]), ...args.slice(1));
    } else if (command === "incoming-source-snapshot" && args.length === 3) {
      await incomingSourceSnapshot(Number(args[0]), ...args.slice(1));
    } else if (command === "completed-proof" && args.length === 9) {
      await completedProof(Number(args[0]), ...args.slice(1));
    } else if (command === "proof-source" && args.length === 11) {
      await prepareProofSource(Number(args[0]), ...args.slice(1));
    } else if (command === "create-proof" && args.length === 10) {
      const predecessor = JSON.parse(args[9]);
      const proof = JSON.parse(args[7]);
      await create(
        Number(args[0]),
        ...args.slice(1, 7),
        predecessor
          ? [predecessor.head, predecessor.binding, proof.sourceReviewOid, proof.sourceTree]
          : undefined,
        undefined,
        proof,
        JSON.parse(args[8]),
      );
    } else if (command === "create" && args.length === 7) {
      await create(Number(args[0]), ...args.slice(1));
    } else if (command === "create-successor" && args.length === 11) {
      await create(Number(args[0]), ...args.slice(1, 7), args.slice(7));
    } else if (command === "create-signing-request" && [8, 12].includes(args.length)) {
      await create(
        Number(args[0]),
        ...args.slice(1, 7),
        args.length === 12 ? args.slice(7, 11) : undefined,
        args.at(-1),
      );
    } else if (command === "check-signing-source" && args.length === 1) {
      for (const name of fs.readdirSync(".local")) {
        if (!/^prepare-baseline-signing\.[a-f0-9]{40}\.json$/u.test(name)) {
          continue;
        }
        const request = JSON.parse(readRegular(join(".local", name)));
        const record = JSON.parse(Buffer.from(request.binding, "base64"));
        if (record.sourceHead === args[0]) {
          throw new Error(
            `Retained signing request exists: .local/${name}; continue that exact request.`,
          );
        }
      }
    } else if (command === "save-signing-request" && args.length === 4) {
      const bytes = fs.readFileSync(0);
      const request = JSON.parse(bytes);
      const record = JSON.parse(Buffer.from(request.binding, "base64"));
      if (
        JSON.stringify(await proofInventory(Object.keys(request.evidence))) !==
        JSON.stringify(request.evidence)
      ) {
        throw new Error("Retained proof changed before sealing the signing request.");
      }
      await checkSource(
        Number(args[0]),
        record.sourceHead,
        request.cwd,
        ...args.slice(1),
        Object.entries(record.authority)
          .map(([path, value]) => `${path} ${value}`)
          .join("\n"),
        request.gitDir,
      );
      const oid = await hash(bytes);
      fs.writeFileSync(signingRequestPath(oid), bytes, { flag: "wx", mode: 0o600 });
      process.stdout.write(oid);
    } else if (command === "continue-signing" && args.length === 3) {
      await continueSigning(Number(args[0]), ...args.slice(1));
    } else if (command === "check-signing" && args.length === 4) {
      await checkSigning(Number(args[0]), ...args.slice(1));
    } else if (command === "check-source" && args.length === 6) {
      await checkSource(Number(args[0]), ...args.slice(1));
    } else if (
      [
        "validate-transition",
        "install-transition",
        "check-transition",
        "restore-transition",
      ].includes(command) &&
      [7, 8].includes(args.length)
    ) {
      await transition(command, Number(args[0]), ...args.slice(1));
    } else {
      throw new Error("Invalid baseline refresh operation.");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
