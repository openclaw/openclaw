import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import nodePath from "node:path";
import { readFileWindowFully } from "@openclaw/fs-safe/advanced";
import { root as openFsRoot, type Root } from "@openclaw/fs-safe/root";
import type {
  SessionDiffFile,
  SessionsDiffResult,
} from "../../packages/gateway-protocol/src/index.js";
import { type GitResult, runGit, runGitBuffered } from "../agents/worktrees/git.js";
import type { SessionDiffBaseline } from "../config/sessions/types.js";
import { normalizeGitPathForFilesystem } from "../infra/git-exec.js";
import type {
  GitCheckoutComparison,
  GitCheckoutDiffInput,
  GitReadOperations,
} from "../infra/git-read-operations.js";
import { untrackedListing } from "../infra/git-untracked-listing.js";
import { hasGitWorkerContext, requestGitWorkerEffect } from "../infra/git-worker-context.js";
import type { GitCheckoutDiscovery, GitWorkerOperations } from "../infra/git-worker-contract.js";
import { isSqliteFilePath } from "../infra/sqlite-file-path.js";
import { parseDiffInventoryZ, splitPatchByFile } from "./session-diff-parser.js";
import {
  loadSessionDiffBranchMetadata,
  resolveSessionDiffBase,
  resolveSessionDiffEmptyTree,
} from "./session-diff-revisions.js";
import { readSessionGitCheckout } from "./session-git-checkout.js";

const MAX_FILES = 500;
const MAX_UNTRACKED_FILES = 100;
const MAX_PATCH_BYTES_PER_FILE = 100_000;
const MAX_TOTAL_PATCH_BYTES = 1_500_000;
const BASELINE_GIT_OPTIONS = {
  timeoutMs: 30_000,
  maxOutputBytes: { stdout: 512_000, stderr: 32 * 1024 },
};
const MAX_BASELINE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_BASELINE_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_CHANGED_LINES = 100_000;
const DIFF_ARGS = ["--no-color", "--no-ext-diff", "--no-textconv"];
const RAW_DIFF_ARGS = ["--raw", "--no-abbrev", ...DIFF_ARGS];
const PATCH_DIFF_ARGS = ["--patch", ...DIFF_ARGS, "--src-prefix=a/", "--dst-prefix=b/"];

function clippedOutput(result: GitResult) {
  return Boolean(result.stdoutTruncatedBytes || result.outputLimitExceeded);
}

async function readGitOutput(cwd: string, args: string[]) {
  try {
    const result = await runGit(cwd, ["-c", "core.quotePath=false", ...args]);
    return result.termination === "exit" && result.code === 0 && !result.outputLimitExceeded
      ? result
      : null;
  } catch {
    return null;
  }
}

async function gitOut(cwd: string, args: string[]): Promise<string | null> {
  const result = await readGitOutput(cwd, args);
  return result && !result.stdoutTruncatedBytes ? result.stdout : null;
}

async function readGitInventory(
  cwd: string,
  args: string[],
  options?: Parameters<typeof runGitBuffered>[2],
) {
  const result = await runGitBuffered(cwd, ["-c", "core.quotePath=false", ...args], options);
  const truncated = result.termination === "output-limit" && result.outputLimitStream === "stdout";
  if (
    result.error ||
    result.errorStream ||
    (!truncated && (result.termination !== "exit" || result.code !== 0))
  ) {
    return undefined;
  }
  const end = truncated ? result.stdout.lastIndexOf(0) + 1 : result.stdout.length;
  return { text: result.stdout.toString("utf8", 0, end), truncated };
}

async function loadCheckoutRevision(
  location: GitCheckoutComparison,
  discovery?: GitCheckoutDiscovery,
) {
  const checkout = await readSessionGitCheckout(location, discovery).catch(() => undefined);
  if (!checkout) {
    return undefined;
  }
  const branch = checkout.head
    ? (await gitOut(checkout.root, ["branch", "--show-current"]))?.trim()
    : undefined;
  return { ...checkout, branch: branch || undefined };
}

type CheckoutRevision = NonNullable<Awaited<ReturnType<typeof loadCheckoutRevision>>>;

function resolveCheckoutBase({ baseCommit, head, branch, root, objectFormat }: CheckoutRevision) {
  if (baseCommit) {
    return Promise.resolve({ base: baseCommit, baseRef: baseCommit });
  }
  return head
    ? resolveSessionDiffBase({ branch, gitOut, head, root })
    : resolveSessionDiffEmptyTree(root, objectFormat);
}

function readPatchHeader(chunk: string): { additions?: number; binary: boolean } {
  const header = /(?:^|\n)(@@ [^\n]*|Binary files [^\n]* differ|GIT binary patch)\n/.exec(
    chunk,
  )?.[1];
  const added = /^@@ -0,0 \+1(?:,(\d+))? @@(?: |$)/.exec(header ?? "");
  return {
    ...(added ? { additions: Number(added[1] ?? 1) } : {}),
    binary: header !== undefined && !header.startsWith("@@ "),
  };
}

async function isPatchableWorkingTreePath(realRoot: string, relPath: string): Promise<boolean> {
  const abs = nodePath.resolve(realRoot, relPath);
  try {
    const info = await fs.lstat(abs);
    if (!info.isFile() || info.nlink !== 1) {
      return false;
    }
    const resolved = await fs.realpath(abs);
    return resolved === realRoot || resolved.startsWith(realRoot + nodePath.sep);
  } catch {
    return false;
  }
}

type PatchBudget = { remaining: number };

function takePatch(
  chunk: string | undefined,
  budget: PatchBudget,
): { patch?: string; truncated?: boolean } {
  if (!chunk) {
    return { truncated: true };
  }
  const bytes = Buffer.byteLength(chunk, "utf8");
  if (bytes > MAX_PATCH_BYTES_PER_FILE || bytes > budget.remaining) {
    return { truncated: true };
  }
  budget.remaining -= bytes;
  return { patch: chunk };
}

async function readUntrackedPaths(
  root: string,
  cwd: string,
  options?: Parameters<typeof runGitBuffered>[2],
) {
  const listing = await readGitInventory(root, (await untrackedListing(root, cwd)).args, options);
  if (!listing) {
    return undefined;
  }
  return {
    paths: listing.text.split("\0", MAX_UNTRACKED_FILES + 1).filter(Boolean),
    truncated: listing.truncated,
  };
}

async function collectUntrackedFiles(
  root: string,
  cwd: string,
  budget: PatchBudget,
  summaryOnly: boolean,
  preparedPaths?: string[],
): Promise<{ files: SessionDiffFile[]; truncated: boolean }> {
  const listing = preparedPaths
    ? { paths: preparedPaths, truncated: false }
    : await readUntrackedPaths(root, cwd);
  if (!listing) {
    throw new Error("Unable to read untracked Git changes");
  }
  const { paths } = listing;
  const truncated = listing.truncated || paths.length > MAX_UNTRACKED_FILES;
  const files: SessionDiffFile[] = [];
  const safePaths: string[] = [];
  for (const filePath of paths.slice(0, MAX_UNTRACKED_FILES)) {
    const file: SessionDiffFile = {
      path: filePath,
      status: "added",
      additions: 0,
      deletions: 0,
      untracked: true,
    };
    files.push(file);
    if (await isPatchableWorkingTreePath(root, filePath)) {
      safePaths.push(filePath);
    } else {
      file.truncated = true;
    }
  }
  if (safePaths.length === 0) {
    return { files, truncated };
  }
  const directory = hasGitWorkerContext()
    ? await requestGitWorkerEffect({ type: "git.temporary-directory", input: {} })
    : await fs.mkdtemp(nodePath.join(os.tmpdir(), "openclaw-diff-"));
  try {
    const objectsPath = await gitOut(root, ["rev-parse", "--git-path", "objects"]);
    if (objectsPath === null) {
      throw new Error("Unable to prepare untracked Git changes");
    }
    const resolveGitPath = (value: string) =>
      nodePath.resolve(root, normalizeGitPathForFilesystem(value.replace(/\r?\n$/, "")));
    const index = nodePath.join(directory, "index");
    const objects = nodePath.join(directory, "objects");
    await fs.mkdir(nodePath.join(objects, "info"), { recursive: true });
    const alternate = [...Buffer.from(resolveGitPath(objectsPath))]
      .map((byte) => `\\${byte.toString(8).padStart(3, "0")}`)
      .join("");
    await fs.writeFile(nodePath.join(objects, "info", "alternates"), `"${alternate}"\n`);
    const env = {
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: objects,
    };
    const args = [
      "--literal-pathspecs",
      "-c",
      "core.quotePath=false",
      "-c",
      "core.filemode=true",
      "-c",
      "core.splitIndex=false",
    ];
    const added = await runGit(
      root,
      [
        ...args,
        "add",
        "--intent-to-add",
        "--sparse",
        "--ignore-errors",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      { env, input: safePaths.join("\0") + "\0" },
    );
    if (added.termination !== "exit" || (added.code !== 0 && added.code !== 1)) {
      throw new Error("Unable to prepare untracked Git changes");
    }
    const read = (selected: string[]) =>
      runGit(
        root,
        [
          ...args,
          "diff",
          ...(summaryOnly ? ["--numstat", "-z", ...DIFF_ARGS] : PATCH_DIFF_ARGS),
          "--ita-invisible-in-index",
          "--",
          ...selected,
        ],
        { env, ...(!summaryOnly ? { maxPatchBytes: MAX_PATCH_BYTES_PER_FILE } : {}) },
      );
    const result = await read(safePaths);
    if (clippedOutput(result)) {
      return { files: [], truncated: true };
    }
    const output: string[] = [];
    const failed = new Set<string>();
    if (result.termination === "exit" && result.code === 0) {
      output.push(result.stdout);
    } else {
      for (const filePath of safePaths) {
        const single = await read([filePath]);
        if (single.termination === "exit" && single.code === 0 && !clippedOutput(single)) {
          output.push(single.stdout);
        } else {
          failed.add(filePath);
        }
      }
    }
    const text = output.join("");
    const stats = summaryOnly ? parseDiffInventoryZ(text).numstat : undefined;
    const patches = summaryOnly ? undefined : splitPatchByFile(text);
    for (const file of files) {
      if (failed.has(file.path)) {
        file.truncated = true;
      }
      if (file.truncated) {
        continue;
      }
      if (stats) {
        const stat = stats.get(file.path);
        if (stat) {
          file.additions = stat.additions;
          file.deletions = stat.deletions;
          if (stat.binary) {
            file.binary = true;
          }
        }
      } else {
        const patch = patches?.get(file.path);
        const header = readPatchHeader(patch ?? "");
        file.additions = header.additions ?? 0;
        if (header.binary) {
          file.binary = true;
        } else {
          Object.assign(file, takePatch(patch, budget));
        }
      }
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
  return { files, truncated };
}

type TrackedFiles = {
  files: SessionDiffFile[];
  truncated: boolean;
  removedObjects?: Map<string, string>;
};

async function collectTrackedFiles(
  root: string,
  revisions: readonly [base: string] | readonly [base: string, target: string],
  budget: PatchBudget,
  summaryOnly: boolean,
): Promise<TrackedFiles> {
  const diffArgs = (options: string[]) => ["diff", "-M", ...options, ...revisions, "--"];
  const inventory = await readGitInventory(root, diffArgs([...RAW_DIFF_ARGS, "--numstat", "-z"]));
  if (!inventory) {
    throw new Error("Unable to read tracked Git changes");
  }
  const {
    entries,
    numstat: combined,
    removedObjects,
  } = parseDiffInventoryZ(inventory.text, inventory.truncated ? MAX_FILES : undefined);
  if (entries.length === 0) {
    return { files: [], truncated: inventory.truncated };
  }
  let numstat = combined;
  if (inventory.truncated && numstat.size < Math.min(MAX_FILES, entries.length)) {
    const stats = await readGitInventory(root, diffArgs([...DIFF_ARGS, "--numstat", "-z"]));
    if (!stats) {
      throw new Error("Unable to read tracked Git changes");
    }
    numstat = parseDiffInventoryZ(stats.text, MAX_FILES).numstat;
  }
  let patch: GitResult | null = null;
  if (!summaryOnly && !inventory.truncated) {
    const totalChangedLines = [...numstat.values()].reduce(
      (sum, entry) => sum + entry.additions + entry.deletions,
      0,
    );
    if (totalChangedLines <= MAX_TOTAL_CHANGED_LINES) {
      patch = await readGitOutput(root, diffArgs(PATCH_DIFF_ARGS));
    }
  }
  const clipped = Boolean(patch?.stdoutTruncatedBytes);
  const chunks = splitPatchByFile(patch?.stdout ?? "", clipped);
  let truncated = inventory.truncated || entries.length > MAX_FILES || clipped;
  const files: SessionDiffFile[] = [];
  for (const entry of entries.slice(0, MAX_FILES)) {
    const stat = numstat.get(entry.path);
    if (stat ? stat.oldPath !== entry.oldPath : inventory.truncated) {
      truncated = true;
      continue;
    }
    const chunk = chunks.get(entry.path);
    const binary = stat?.binary === true || (chunk !== undefined && readPatchHeader(chunk).binary);
    const file: SessionDiffFile = {
      path: entry.path,
      status: entry.status,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
    };
    if (entry.oldPath) {
      file.oldPath = entry.oldPath;
    }
    if (binary) {
      file.binary = true;
    }
    if (binary || summaryOnly) {
      files.push(file);
      continue;
    }
    const safe =
      !chunk ||
      revisions.length === 2 ||
      entry.status === "deleted" ||
      (await isPatchableWorkingTreePath(root, entry.path));
    if (!safe) {
      file.truncated = true;
      files.push(file);
      continue;
    }
    Object.assign(file, takePatch(chunk, budget));
    files.push(file);
  }
  return { files, truncated, removedObjects };
}

type CheckoutDiffResult = GitReadOperations["checkout.diff"]["output"];

export async function collectCheckoutDiff(
  params: GitWorkerOperations["checkout.diff"]["input"],
  discovery?: GitCheckoutDiscovery,
): Promise<CheckoutDiffResult> {
  const empty = (
    unavailableReason?: NonNullable<SessionsDiffResult["unavailableReason"]>,
  ): CheckoutDiffResult => ({
    files: [],
    additions: 0,
    deletions: 0,
    ...(unavailableReason ? { unavailableReason } : {}),
  });
  const checkout = await loadCheckoutRevision(params, discovery);
  if (!checkout) {
    return empty("not_git");
  }
  const { root, head, branch, objectFormat } = checkout;
  const scope = params.scope ?? "all";
  const summaryOnly = params.summaryOnly === true;
  const worktreeStatus =
    params.worktreeStatus?.root === root && params.worktreeStatus.head === head
      ? params.worktreeStatus
      : undefined;
  const branchBasePromise = resolveCheckoutBase(checkout);
  const metadataPromise = summaryOnly
    ? Promise.resolve({})
    : branchBasePromise.then((resolved) =>
        head && resolved
          ? loadSessionDiffBranchMetadata({ base: resolved.base, gitOut, head, root })
          : {},
      );
  const buildRepositoryFields = (
    resolvedBase: { base: string; baseRef?: string } | null,
    resolvedMetadata: Awaited<ReturnType<typeof loadSessionDiffBranchMetadata>>,
  ) => ({
    root,
    ...(branch ? { branch } : {}),
    ...(resolvedBase?.baseRef ? { baseRef: resolvedBase.baseRef } : {}),
    ...resolvedMetadata,
  });
  const collectFiles = async (
    revisions: readonly [string] | readonly [string, string] | undefined,
  ): Promise<{
    tracked: TrackedFiles;
    untracked: { files: SessionDiffFile[]; truncated: boolean };
  }> => {
    const budget: PatchBudget = { remaining: MAX_TOTAL_PATCH_BYTES };
    if (summaryOnly && scope !== "commit") {
      const [tracked, untracked] = await Promise.all([
        revisions
          ? collectTrackedFiles(root, revisions, budget, true)
          : Promise.resolve({ files: [], truncated: false }),
        collectUntrackedFiles(root, params.cwd, budget, true, worktreeStatus?.untrackedPaths),
      ]);
      return { tracked, untracked };
    }
    const tracked = revisions
      ? await collectTrackedFiles(root, revisions, budget, summaryOnly)
      : { files: [], truncated: false };
    const untracked =
      scope === "commit"
        ? { files: [], truncated: false }
        : await collectUntrackedFiles(
            root,
            params.cwd,
            budget,
            summaryOnly,
            worktreeStatus?.untrackedPaths,
          );
    return { tracked, untracked };
  };

  let branchBase: { base: string; baseRef?: string } | null;
  let metadata: Awaited<ReturnType<typeof loadSessionDiffBranchMetadata>>;
  let revisions: readonly [string] | readonly [string, string] | undefined;
  let collected: Awaited<ReturnType<typeof collectFiles>>;

  if (scope === "uncommitted" && head) {
    revisions = [head];
    if (worktreeStatus?.clean) {
      [branchBase, metadata] = await Promise.all([branchBasePromise, metadataPromise]);
      return {
        ...buildRepositoryFields(branchBase, metadata),
        files: [],
        additions: 0,
        deletions: 0,
      };
    }
    [branchBase, metadata, collected] = await Promise.all([
      branchBasePromise,
      metadataPromise,
      collectFiles(revisions),
    ]);
  } else {
    [branchBase, metadata] = await Promise.all([branchBasePromise, metadataPromise]);
    const repositoryFields = buildRepositoryFields(branchBase, metadata);
    const unknownCommit = (): CheckoutDiffResult => ({
      ...repositoryFields,
      files: [],
      additions: 0,
      deletions: 0,
      unavailableReason: "unknown_commit",
    });
    if (scope === "commit") {
      if (!head || !branchBase || branchBase.base === "HEAD" || branchBase.base === head) {
        return unknownCommit();
      }
      const commit = (
        await gitOut(root, [
          "rev-parse",
          "--verify",
          "--quiet",
          "--end-of-options",
          `${params.commit}^{commit}`,
        ])
      )?.trim();
      if (!commit) {
        return unknownCommit();
      }
      const isCommitInHeadHistory =
        (await gitOut(root, ["merge-base", "--is-ancestor", commit, head])) !== null;
      const isCommitInBaseHistory =
        (await gitOut(root, ["merge-base", "--is-ancestor", commit, branchBase.base])) !== null;
      if (!isCommitInHeadHistory || isCommitInBaseHistory) {
        return unknownCommit();
      }
      const parent = (
        await gitOut(root, ["rev-parse", "--verify", "--quiet", `${commit}^`])
      )?.trim();
      const commitBase = parent
        ? { base: parent }
        : await resolveSessionDiffEmptyTree(root, objectFormat);
      revisions = commitBase ? [commitBase.base, commit] : undefined;
    } else {
      revisions = branchBase ? [branchBase.base] : undefined;
    }
    if (worktreeStatus?.clean && revisions?.length === 1 && revisions[0] === head) {
      return { ...repositoryFields, files: [], additions: 0, deletions: 0 };
    }
    collected = await collectFiles(revisions);
  }
  const repositoryFields = buildRepositoryFields(branchBase, metadata);
  const { tracked, untracked } = collected;
  const files = [...tracked.files, ...untracked.files].toSorted((a, b) =>
    a.path.localeCompare(b.path),
  );
  const additions = files.reduce((sum, file) => sum + file.additions, 0);
  const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
  const truncated =
    tracked.truncated || untracked.truncated || files.some((file) => file.truncated === true);
  const diff = {
    ...repositoryFields,
    files,
    additions,
    deletions,
    ...(truncated ? { truncated: true } : {}),
  };
  return params.sessionId
    ? await applySessionDiffBaseline({
        baseline: params.baseline,
        checkout,
        branchBase,
        diff,
        removedObjects: tracked.removedObjects,
        scope,
        sessionId: params.sessionId,
      })
    : diff;
}

type BaselineCandidate = Pick<SessionDiffFile, "oldPath" | "path" | "status" | "untracked"> & {
  removedObject?: string;
};

type BaselineHashBudget = { remaining: number };

type BaselineContent = { content: string; bytes?: Buffer };

function hashBaselineDescriptor(
  candidate: BaselineCandidate,
  { content, bytes }: BaselineContent,
): string {
  return crypto
    .createHash("sha256")
    .update(
      [
        candidate.path,
        candidate.oldPath ?? "",
        candidate.status,
        candidate.untracked === true ? "untracked" : "tracked",
        content,
      ].join("\0"),
    )
    .update(bytes ?? "")
    .digest("hex");
}

function fingerprintBaselineFile(
  candidate: BaselineCandidate,
  data: BaselineContent,
  branchOnly = false,
) {
  if (candidate.status !== "deleted" && candidate.status !== "renamed") {
    return hashBaselineDescriptor(candidate, data);
  }
  if (!candidate.removedObject) {
    return undefined;
  }
  const source = branchOnly ? `base\0${candidate.removedObject}` : candidate.removedObject;
  return hashBaselineDescriptor(
    candidate,
    candidate.status === "deleted"
      ? { content: source }
      : { content: `${source}\0${data.content}`, bytes: data.bytes },
  );
}

function matchesDescriptor(
  saved: Set<string>,
  candidate: BaselineCandidate,
  data: BaselineContent,
  includeBranch: boolean,
) {
  const fingerprint = fingerprintBaselineFile(candidate, data);
  if (fingerprint && saved.has(fingerprint)) {
    return "shared";
  }
  const alternate =
    includeBranch && candidate.removedObject && fingerprintBaselineFile(candidate, data, true);
  return alternate && saved.has(alternate) ? "branch" : undefined;
}

const deletedContent = { content: "" };

async function createBaselineReader(root: string) {
  const directory = await openFsRoot(root, {
    hardlinks: "reject",
    symlinks: "follow-parents-within-root",
  }).catch(() => undefined);
  const budget: BaselineHashBudget = { remaining: MAX_BASELINE_TOTAL_BYTES };
  return (candidate: BaselineCandidate) =>
    readBaselineContent({ root, directory, budget, candidate });
}

async function readBaselineContent(params: {
  budget: BaselineHashBudget;
  candidate: BaselineCandidate;
  directory: Root | undefined;
  root: string;
}): Promise<BaselineContent | undefined> {
  const { candidate } = params;
  if (candidate.status === "deleted") {
    return deletedContent;
  }
  const absolutePath = nodePath.resolve(params.root, candidate.path);
  const relativePath = nodePath.relative(params.root, absolutePath);
  if (
    relativePath === ".." ||
    relativePath.startsWith(`..${nodePath.sep}`) ||
    nodePath.isAbsolute(relativePath)
  ) {
    return undefined;
  }
  const initial = await fs.lstat(absolutePath).catch(() => undefined);
  if (!initial) {
    return undefined;
  }
  if (initial.isSymbolicLink()) {
    const target = await fs.readlink(absolutePath).catch(() => undefined);
    return target === undefined ? undefined : { content: `symlink:${target}` };
  }
  if (initial.nlink !== 1 || isSqliteFilePath(absolutePath)) {
    return undefined;
  }
  const opened = await params.directory
    ?.open(`.${nodePath.sep}${relativePath}`)
    .catch(() => undefined);
  if (!opened) {
    return undefined;
  }
  await using file = opened;
  const { mode, size } = file.stat;
  if (size > MAX_BASELINE_FILE_BYTES || size > params.budget.remaining) {
    return undefined;
  }
  params.budget.remaining -= size;
  const buffer = Buffer.allocUnsafe(size);
  if ((await readFileWindowFully(file.handle, buffer, 0)) !== size) {
    return undefined;
  }
  return { content: `${mode}\0${size}`, bytes: buffer };
}

function differsFromHead(base: string | undefined, head: string | undefined) {
  return base !== undefined && head !== undefined && base !== "HEAD" && base !== head;
}

async function readTrackedBaseline(root: string, base: string | undefined) {
  if (!base) {
    return undefined;
  }
  const inventory = await readGitInventory(
    root,
    ["diff", "-M", base, ...RAW_DIFF_ARGS, "-z"],
    BASELINE_GIT_OPTIONS,
  );
  if (!inventory) {
    return undefined;
  }
  const { entries, removedObjects } = parseDiffInventoryZ(inventory.text);
  const files = new Map<string, BaselineCandidate>();
  for (const file of entries.slice(0, MAX_FILES)) {
    files.set(file.path, withRemovedObject(file, removedObjects));
  }
  const truncated = inventory.truncated || entries.length > MAX_FILES;
  return { files, removedObjects: truncated ? undefined : removedObjects, truncated };
}

function withRemovedObject(
  file: BaselineCandidate,
  objects?: Map<string, string>,
): BaselineCandidate {
  const source =
    file.status === "deleted" ? file.path : file.status === "renamed" ? file.oldPath : undefined;
  return source ? { ...file, removedObject: objects?.get(source) } : file;
}

export async function collectCheckoutDiffBaseline(
  params: GitCheckoutComparison,
  discovery?: GitCheckoutDiscovery,
): Promise<GitReadOperations["checkout.baseline"]["output"]> {
  const checkout = await loadCheckoutRevision(params, discovery);
  if (!checkout) {
    return undefined;
  }
  const { root, head } = checkout;
  const base = (await resolveCheckoutBase(checkout))?.base;
  const compareHead = differsFromHead(base, head);
  const [tracked, working, listing] = await Promise.all([
    readTrackedBaseline(root, base),
    compareHead ? readTrackedBaseline(root, head) : undefined,
    readUntrackedPaths(root, params.cwd, BASELINE_GIT_OPTIONS),
  ]);
  const untracked = listing?.paths ?? [];
  let truncated =
    !listing ||
    listing.truncated ||
    !tracked ||
    tracked.truncated ||
    (compareHead && (!working || working.truncated)) ||
    untracked.length > MAX_UNTRACKED_FILES;
  const sources: BaselineCandidate[][] = [
    [...(tracked?.files.values() ?? [])],
    [...(working?.files.values() ?? [])],
    untracked.slice(0, MAX_UNTRACKED_FILES).map((path) => ({
      path,
      status: "added" as const,
      untracked: true,
    })),
  ];
  const candidates = new Set<BaselineCandidate>();
  const count = Math.max(...sources.map((source) => source.length));
  for (let i = 0; i < count; i++) {
    for (const source of sources) {
      const file = source[i];
      if (file) {
        candidates.add(file.untracked ? file : (tracked?.files.get(file.path) ?? file));
      }
    }
  }
  const read = await createBaselineReader(root);
  const files: SessionDiffBaseline["files"] = [];
  for (const candidate of candidates) {
    const { path } = candidate;
    const other = candidate.untracked ? undefined : working?.files.get(path);
    const data = await read(candidate);
    if (!data) {
      truncated = true;
      continue;
    }
    const sameChange =
      candidate.status === other?.status &&
      candidate.oldPath === other.oldPath &&
      candidate.removedObject === other.removedObject;
    const record = (file: BaselineCandidate, onlyBranch: boolean) => {
      const fingerprint = fingerprintBaselineFile(file, data, onlyBranch);
      if (fingerprint) {
        files.push({ path, fingerprint });
      } else {
        truncated = true;
      }
    };
    const sharedSource =
      candidate.oldPath &&
      candidate.removedObject === working?.removedObjects?.get(candidate.oldPath);
    record(candidate, compareHead && !sameChange && !sharedSource);
    if (other && !sameChange) {
      record(other, false);
    }
  }
  return {
    version: 1,
    root,
    files: files.toSorted((left, right) => left.path.localeCompare(right.path)),
    ...(truncated ? { truncated: true } : {}),
  };
}

type PendingBaselineFiles = Map<
  string,
  { file: SessionDiffFile; data: BaselineContent; saved: Set<string> }
>;

async function compareBaselineFiles(
  root: string,
  base: string | undefined,
  pending: PendingBaselineFiles,
) {
  const tracked = await readTrackedBaseline(root, base);
  const matches = new Map<string, BaselineCandidate>();
  const matchedSources = new Map<string, { object: string; branchOnly: boolean }>();
  for (const candidate of tracked?.files.values() ?? []) {
    const { path, oldPath, status } = candidate;
    const current = pending.get(path);
    if (!current || (status === current.file.status && oldPath === current.file.oldPath)) {
      continue;
    }
    const match = matchesDescriptor(current.saved, candidate, current.data, true);
    const legacyDestination =
      !match &&
      !current.file.oldPath &&
      status === "renamed" &&
      current.saved.has(hashBaselineDescriptor(candidate, current.data));
    if (match || legacyDestination) {
      matches.set(path, candidate);
      if (match && status === "renamed" && oldPath && candidate.removedObject) {
        matchedSources.set(oldPath, {
          object: candidate.removedObject,
          branchOnly: match === "branch",
        });
      }
    }
  }
  return { matches, matchedSources, complete: tracked !== undefined && !tracked.truncated };
}

async function compareDefaultBase(
  checkout: CheckoutRevision,
  pending: PendingBaselineFiles,
  branch?: BaselineComparison,
) {
  const base = await resolveCheckoutBase({ ...checkout, baseCommit: undefined });
  if (base?.base === checkout.baseCommit) {
    return branch ?? compareBaselineFiles(checkout.root, undefined, pending);
  }
  return compareBaselineFiles(checkout.root, base?.base, pending);
}

type BaselineComparison = Awaited<ReturnType<typeof compareBaselineFiles>>;

export function matchesSessionBaselineRoot(
  stored: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return stored === root || (platform === "win32" && stored.replaceAll("/", "\\") === root);
}

async function applySessionDiffBaseline(params: {
  baseline: SessionDiffBaseline | undefined;
  checkout: CheckoutRevision;
  branchBase: { base: string } | null;
  diff: CheckoutDiffResult;
  removedObjects: Map<string, string> | undefined;
  scope: NonNullable<GitCheckoutDiffInput["scope"]>;
  sessionId: string;
}): Promise<CheckoutDiffResult> {
  const { baseline, diff } = params;
  if (
    baseline?.version !== 1 ||
    baseline.sessionId !== params.sessionId ||
    !diff.root ||
    !matchesSessionBaselineRoot(baseline.root, diff.root)
  ) {
    return diff;
  }
  const fingerprints = new Map<string, Set<string>>();
  for (const { path, fingerprint } of baseline.files) {
    const saved = fingerprints.get(path) ?? new Set<string>();
    saved.add(fingerprint);
    fingerprints.set(path, saved);
  }
  if (!diff.files.some((file) => fingerprints.has(file.path))) {
    return diff;
  }
  const read = await createBaselineReader(diff.root);
  const base = params.branchBase?.base;
  const differentBase = differsFromHead(base, params.checkout.head);
  const compareBranch = params.scope === "uncommitted" && differentBase;
  const deletions = new Map(
    diff.files.filter((file) => file.status === "deleted").map((file) => [file.path, file]),
  );
  const allFromBranch = params.scope === "all" && differentBase;
  const compareHead = allFromBranch && params.checkout.baseCommit && deletions.size > 0;
  const unchanged = new Set<SessionDiffFile>();
  const includeBranch = params.scope !== "uncommitted";
  const savedDeletion = (path: string) => {
    const saved = fingerprints.get(path);
    return (
      saved &&
      matchesDescriptor(
        saved,
        withRemovedObject({ path, status: "deleted" }, params.removedObjects),
        deletedContent,
        includeBranch,
      )
    );
  };
  const pending: PendingBaselineFiles = new Map();
  let working: ReturnType<typeof readTrackedBaseline> | undefined;
  const headComparison = () => {
    working ??= readTrackedBaseline(params.checkout.root, params.checkout.head);
    return working;
  };
  const hideHeadSource = async (path: string, data: BaselineContent, saved: Set<string>) => {
    const other = (await headComparison())?.files.get(path);
    const deletion = other?.status === "renamed" && other.oldPath && deletions.get(other.oldPath);
    if (deletion && matchesDescriptor(saved, other, data, false)) {
      unchanged.add(deletion);
      return true;
    }
    return false;
  };
  for (const file of diff.files) {
    const saved = fingerprints.get(file.path);
    if (!saved) {
      continue;
    }
    const data = await read(file);
    if (!data) {
      continue;
    }
    if (
      matchesDescriptor(saved, withRemovedObject(file, params.removedObjects), data, includeBranch)
    ) {
      unchanged.add(file);
      if (!compareHead || saved.size === 1 || file.untracked || file.status === "deleted") {
        continue;
      }
      if (await hideHeadSource(file.path, data, saved)) {
        continue;
      }
    }
    if (
      !file.untracked &&
      file.status !== "deleted" &&
      (compareBranch || params.checkout.baseCommit || (allFromBranch && file.oldPath))
    ) {
      pending.set(file.path, { file, data, saved });
    }
  }
  let branch: BaselineComparison | undefined;
  let previous: BaselineComparison | undefined;
  const provesEarlierMove = (
    source: string,
    objects: Map<string, string> | undefined,
    allowBranch = includeBranch,
  ) => {
    const object = objects?.get(source);
    if (!object || branch?.complete === false || previous?.complete === false) {
      return false;
    }
    return [branch, previous].some((comparison) => {
      const earlier = comparison?.matchedSources.get(source);
      return earlier?.object === object && (allowBranch || !earlier.branchOnly);
    });
  };
  for (const { file, data, saved } of pending.values()) {
    const exact = unchanged.has(file);
    const source = exact ? undefined : file.oldPath;
    const deleted = source && savedDeletion(source);
    const missingSource = source && !deleted;
    const keepSource = missingSource && (baseline.truncated || saved.size > 1);
    if (keepSource && !deletions.size) {
      continue;
    }
    let match: BaselineCandidate | undefined;
    if (compareBranch) {
      branch ??= await compareBaselineFiles(diff.root, base, pending);
      match = branch.matches.get(file.path);
    }
    if (params.checkout.baseCommit && (!match || missingSource)) {
      previous ??= await compareDefaultBase(params.checkout, pending, branch);
      match ??= previous.matches.get(file.path);
    }
    if (!match && allFromBranch && deleted) {
      const other = (await headComparison())?.files.get(file.path);
      if (other?.status === "renamed" && matchesDescriptor(saved, other, data, false)) {
        match = other;
      }
    }
    if (match) {
      const deletion = match.status === "renamed" && match.oldPath && deletions.get(match.oldPath);
      if (
        deletion &&
        (provesEarlierMove(deletion.path, params.removedObjects) ||
          (compareHead &&
            provesEarlierMove(deletion.path, (await headComparison())?.removedObjects, false)))
      ) {
        unchanged.add(deletion);
      }
      if (keepSource || (missingSource && !provesEarlierMove(source, params.removedObjects))) {
        continue;
      }
      unchanged.add(file);
      if (!exact && compareHead && (saved.size > 1 || match.status === "renamed")) {
        await hideHeadSource(file.path, data, saved);
      }
    }
  }
  const files = diff.files.filter((file) => !unchanged.has(file));
  if (files.length === diff.files.length) {
    return diff;
  }
  return {
    ...diff,
    files,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  };
}
