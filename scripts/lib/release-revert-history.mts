import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

type RevertCommit = { hash: string; subject: string; body: string };

export const RELEASE_REVERT_LOG_FILTERS = [
  "--grep=^[[:space:]]*This reverts commit ",
  "--grep=^[[:space:]]*Reverts ",
];

export function standardRevertedHash(message: string) {
  const paragraphs = message
    .trim()
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim());
  const messageIsRevert = /^(?:[a-z][a-z0-9-]*(?:\([^)]+\))?!?:\s*)?revert\b/i.test(
    paragraphs[0] ?? "",
  );
  for (const [index, paragraph] of paragraphs.entries()) {
    const revertedHash = paragraph.match(/^This reverts commit ([0-9a-f]{7,40})\.$/i)?.[1];
    if (!revertedHash) {
      continue;
    }
    // GitHub squash messages can embed a reverted intermediate commit. Its
    // marker follows the corresponding bullet and does not revert the squash.
    if (!messageIsRevert && /^\*\s+Revert\b/i.test(paragraphs[index - 1] ?? "")) {
      continue;
    }
    return revertedHash;
  }
  return undefined;
}

function multiRevertedHashes({ subject, body }: RevertCommit) {
  if (!/^(?:[a-z][a-z0-9-]*(?:\([^)]+\))?!?:\s*)?revert\b/i.test(subject)) {
    return [];
  }
  const declarations = body
    .trim()
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .map((paragraph) =>
      paragraph.match(
        /^Reverts ([0-9a-f]{40}(?:, [0-9a-f]{40})*(?:,? and [0-9a-f]{40}))(?:\.| to restore the previous behavior\.)$/i,
      ),
    )
    .filter(Boolean);
  if (declarations.length !== 1) {
    return [];
  }
  const targets: string[] = declarations[0]?.[1]?.toLowerCase().match(/[0-9a-f]{40}/g) ?? [];
  return new Set(targets).size === targets.length ? targets : [];
}

function verifyMultiRevert(rootDir: string, hash: string, targets: string[]) {
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  let temporaryDirectory: string | undefined;
  try {
    const parents = git(["rev-list", "--parents", "-n", "1", hash]).split(/\s+/);
    if (parents.length !== 2) {
      throw new Error("the revert must have exactly one parent");
    }
    const parent = parents[1]!;
    for (const target of targets) {
      if (
        git(["rev-parse", "--verify", `${target}^{commit}`]) !== target ||
        git(["merge-base", target, parent]) !== target
      ) {
        throw new Error(`target ${target} must be an existing ancestor of the revert parent`);
      }
      if (git(["rev-list", "--parents", "-n", "1", target]).split(/\s+/).length !== 2) {
        throw new Error(`target ${target} must have exactly one parent`);
      }
    }
    const orderedTargets = git(["rev-list", "--topo-order", parent])
      .split("\n")
      .filter((candidate) => targets.includes(candidate));
    const originalObjects = git(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
    const directory = mkdtempSync(path.join(tmpdir(), "openclaw-release-revert-"));
    temporaryDirectory = directory;
    const objects = path.join(directory, "objects");
    mkdirSync(objects);
    const env = {
      ...process.env,
      GIT_NO_LAZY_FETCH: "1",
      GIT_INDEX_FILE: path.join(directory, "index"),
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [
        JSON.stringify(originalObjects),
        process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
      ]
        .filter(Boolean)
        .join(path.delimiter),
    };
    const privateGit = (args: string[], input?: Buffer) =>
      execFileSync("git", ["-c", `core.hooksPath=${path.join(directory, "hooks")}`, ...args], {
        cwd: rootDir,
        env,
        input,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["pipe", "pipe", "pipe"],
      });
    privateGit(["read-tree", parent]);
    for (const target of orderedTargets) {
      // Keep patch bytes intact; text decoding corrupts binary/non-UTF-8 reversals.
      const patch = privateGit([
        "diff-tree",
        "--binary",
        "--full-index",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "-p",
        `${target}^`,
        target,
      ]);
      privateGit(["apply", "--cached", "--reverse", "--whitespace=nowarn", "-"], patch);
    }
    const reversedTree = privateGit(["write-tree"]).toString("utf8").trim();
    if (reversedTree !== git(["rev-parse", `${hash}^{tree}`])) {
      throw new Error("declared inverse patches do not reproduce the complete revert tree");
    }
  } catch (error) {
    throw new Error(
      `could not verify explicit multi-commit revert ${hash}: ${error instanceof Error ? error.message : String(error)}`,
      {
        cause: error,
      },
    );
  } finally {
    if (temporaryDirectory) {
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  }
}

export function analyzeReleaseReverts<T extends RevertCommit>(
  history: Iterable<T>,
  {
    rootDir = process.cwd(),
    verifyAllBatches = true,
    isRevertDropped,
  }: {
    rootDir?: string;
    verifyAllBatches?: boolean;
    isRevertDropped?: (commit: T) => boolean;
  } = {},
) {
  const targetsByCommit = new Map<string, { hashes: string[]; batch: boolean }>();
  const verifiedBatches = new Set<string>();
  function declarationFor(commit: RevertCommit) {
    let declaration = targetsByCommit.get(commit.hash);
    if (!declaration) {
      const standard = standardRevertedHash(commit.body);
      const hashes = standard ? [standard] : multiRevertedHashes(commit);
      declaration = { hashes, batch: !standard && hashes.length > 0 };
      targetsByCommit.set(commit.hash, declaration);
    }
    return declaration;
  }
  function revertedHashesFor(commit: RevertCommit) {
    const { hashes, batch } = declarationFor(commit);
    if (batch && !verifiedBatches.has(commit.hash)) {
      verifyMultiRevert(rootDir, commit.hash, hashes);
      verifiedBatches.add(commit.hash);
    }
    return hashes;
  }

  const commits = new Map<string, T & { isRevert: boolean; revertedHashes: string[] }>();
  for (const commit of history) {
    const revertedHashes = verifyAllBatches
      ? revertedHashesFor(commit)
      : declarationFor(commit).hashes;
    const isRevert = revertedHashes.length > 0 || commit.subject.startsWith('Revert "');
    commits.set(commit.hash, { ...commit, isRevert, revertedHashes });
  }

  function inRangeTarget(ref: string) {
    return ref.length === 40
      ? commits.has(ref)
        ? ref
        : undefined
      : [...commits.keys()].find((hash) => hash.startsWith(ref));
  }

  const revertsByTarget = new Map<string, string[]>();
  for (const commit of commits.values()) {
    for (const ref of commit.revertedHashes) {
      const target = inRangeTarget(ref);
      if (target) {
        const reverts = revertsByTarget.get(target) ?? [];
        reverts.push(commit.hash);
        revertsByTarget.set(target, reverts);
      }
    }
  }

  const active = new Map<string, boolean>();
  function isActive(hash: string): boolean {
    const cached = active.get(hash);
    if (cached !== undefined) {
      return cached;
    }
    const commit = commits.get(hash);
    if (commit?.isRevert && isRevertDropped?.(commit)) {
      active.set(hash, false);
      return false;
    }
    if (commit && !verifyAllBatches) {
      revertedHashesFor(commit);
    }
    const cancellingReverts = revertsByTarget.get(hash) ?? [];
    const value = !cancellingReverts.some((revertHash) => isActive(revertHash));
    active.set(hash, value);
    return value;
  }

  return { commits, inRangeTarget, isActive, revertedHashesFor };
}
