import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { readRegularFile } from "@openclaw/fs-safe/advanced";
import { unavailableDiffRevision, type DiffReadTiming } from "../infra/diff-read-timing.js";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import { GitCommandTimeoutError, requireGitCommandOutput } from "../infra/git-exec.js";
import type { GitCheckoutContext, GitReadOperations } from "../infra/git-read-operations.js";
import {
  readGitHead,
  readGitMetadataDirectories,
  readGitMetadataFile,
  readGitMetadataPrefix,
  readGitBranchTrackingRemotes,
  readGitRefs,
} from "../infra/git-root.js";
import { untrackedListing } from "../infra/git-untracked-listing.js";
import {
  canReadGitFilesystemRefs,
  gitFilesystemEnvironmentRevision,
} from "../infra/git-worker-context.js";
import type { GitCheckoutDiscovery, GitWorkerOperations } from "../infra/git-worker-contract.js";
import { findSessionGitRoot, readSessionGitCheckout } from "../sessions/session-git-checkout.js";
import {
  readCheckoutDiffRevision,
  readGitInstallationFiles,
} from "./control-ui-session-diff-revision.js";
import {
  gitOutput,
  isAncestor,
  runPullRequestGit,
  readCheckoutHead,
  readRemoteRevisions,
  resolveBranchLanding,
} from "./control-ui-session-prs-landing.js";
import { parseGitHubRemoteUrl } from "./github-remote.js";

const MAX_FORK_HEAD_CANDIDATES = 3;

function canDiscoverAlternateForkHeads(
  branch: string | null,
  defaultBranch: string | undefined,
): branch is string {
  return branch !== null && branch !== "HEAD" && branch !== defaultBranch;
}

export async function readCheckoutGitRevision(
  input: GitReadOperations["checkout.revision"]["input"],
  timing?: DiffReadTiming,
): Promise<GitReadOperations["checkout.revision"]["output"]> {
  const { root: cwd, scope, gitSearchPath, branch, defaultBranch, paths: revisionPaths } = input;
  const environment = gitFilesystemEnvironmentRevision();
  if (!environment) {
    return unavailableDiffRevision(timing, "no-revision-environment");
  }
  try {
    if (scope === "diff") {
      return await readCheckoutDiffRevision(cwd, input, timing);
    }
    const root = scope === "context" ? findSessionGitRoot(cwd, input.workspaceRoot) : cwd;
    if (!root) {
      return null;
    }
    const head = readGitHead(root, { maxDepth: 1 });
    const checkout = readCheckoutHead(root, head);
    const defaultRef = readDefaultRef(checkout);
    if (
      !head ||
      !checkout ||
      checkout.branch === undefined ||
      (scope === "context" && defaultRef === undefined)
    ) {
      return null;
    }
    const gitDir = nodePath.dirname(head.headPath);
    const configs = [
      nodePath.join(checkout.refsBase, "config"),
      nodePath.join(gitDir, "config.worktree"),
    ];
    const paths = [nodePath.join(root, ".git")];
    if (scope === "context") {
      if (revisionPaths?.some((file) => !nodePath.isAbsolute(file))) {
        return null;
      }
      configs.push(...(revisionPaths ?? []).filter((file) => file !== os.devNull));
      if (gitSearchPath !== undefined) {
        if (!gitSearchPath || nodePath.dirname(root).includes(nodePath.delimiter)) {
          return null;
        }
        const installation = await readGitInstallationFiles(root, environment, gitSearchPath);
        if (!installation?.config.length) {
          return null;
        }
        configs.push(...installation.config.filter((file) => file !== os.devNull));
      }
      paths.push(
        nodePath.join(checkout.refsBase, "objects"),
        nodePath.join(checkout.refsBase, "refs"),
      );
    }
    if (scope === "worktree") {
      paths.push(nodePath.join(gitDir, "index"));
    }
    const replacements = nodePath.join(checkout.refsBase, "refs/replace");
    let packedReplacements: string[] = [];
    if (scope !== "context") {
      paths.push(
        nodePath.join(checkout.refsBase, "shallow"),
        nodePath.join(checkout.refsBase, "info/grafts"),
      );
      if (fs.existsSync(replacements)) {
        paths.push(
          ...listDirectoryTreeStrictSync(replacements).map(({ relativePath }) =>
            nodePath.join(replacements, relativePath),
          ),
        );
      }
      const packed = nodePath.join(checkout.refsBase, "packed-refs");
      if (fs.existsSync(packed)) {
        packedReplacements = fs
          .readFileSync(packed, "utf8")
          .split("\n")
          .filter((line) => /\srefs\/replace\//u.test(line))
          .toSorted();
      }
    }
    const selectedBranch = branch ?? checkout.branch;
    const selectedDefault = defaultBranch ? `origin/${defaultBranch}` : defaultRef;
    const defaultBranchName = defaultRef?.replace(/^origin\//, "");
    const tips =
      scope !== "context"
        ? await readRemoteRevisions(
            root,
            [
              ...(selectedBranch ? [`refs/remotes/origin/${selectedBranch}`] : []),
              ...(selectedDefault ? [`refs/remotes/${selectedDefault}`] : []),
            ],
            checkout,
          )
        : [];
    const trackingRemotes =
      scope === "context" && canDiscoverAlternateForkHeads(selectedBranch, defaultBranchName)
        ? readGitBranchTrackingRemotes(checkout.refsBase, selectedBranch)
        : null;
    return {
      key: JSON.stringify([
        scope !== "context" ? checkout : { branch: checkout.branch, refsBase: checkout.refsBase },
        defaultRef,
        [...tips],
        packedReplacements,
        trackingRemotes,
        [...paths, ...configs].toSorted().map((file) => {
          const stat = fs.lstatSync(file, { throwIfNoEntry: false });
          if (
            stat &&
            scope === "context" &&
            configs.includes(file) &&
            (!stat.isFile() ||
              /\[\s*include|worktree\s*=/i.test(readGitMetadataFile(file).toString("utf8")))
          ) {
            throw new Error("Git configuration requires fresh checkout discovery");
          }
          if (
            stat?.isSymbolicLink() ||
            (stat?.isFile() &&
              file.startsWith(`${replacements}${nodePath.sep}`) &&
              readGitMetadataPrefix(file).startsWith("ref:"))
          ) {
            throw new Error("Symbolic Git metadata requires Git discovery");
          }
          return stat?.isDirectory()
            ? [file, stat.dev, stat.ino]
            : [file, stat?.ino, stat?.size, stat?.mtimeMs, stat?.ctimeMs];
        }),
      ]),
    };
  } catch (error) {
    return unavailableDiffRevision(timing, undefined, error);
  }
}

function readDefaultRef(head: ReturnType<typeof readCheckoutHead>): string | null | undefined {
  if (!head) {
    return undefined;
  }
  try {
    const ref = "refs/remotes/origin/HEAD";
    if (
      fs.lstatSync(nodePath.join(head.refsBase, ref), { throwIfNoEntry: false })?.isSymbolicLink()
    ) {
      return undefined;
    }
    const raw = readGitRefs(head.refsBase, [ref]).get(ref);
    if (raw === null) {
      return null;
    }
    const match = /^ref:\s+(refs\/remotes\/(origin\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*))$/u.exec(
      raw ?? "",
    );
    if (!match) {
      return undefined;
    }
    const target = match[1]!;
    const short = match[2]!;
    const aliases = [
      `refs/${short}`,
      `refs/tags/${short}`,
      `refs/heads/${short}`,
      `refs/remotes/${short}/HEAD`,
    ];
    const values = readGitRefs(head.refsBase, [target, ...aliases]);
    const value = values.get(target);
    return (value === null || /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/iu.test(value ?? "")) &&
      !fs
        .lstatSync(nodePath.join(head.refsBase, target), { throwIfNoEntry: false })
        ?.isSymbolicLink() &&
      !fs.existsSync(nodePath.join(head.refsBase, short)) &&
      aliases.every((alias) => values.get(alias) === null)
      ? short
      : undefined;
  } catch {
    return undefined;
  }
}

async function readForkHeadCandidates(
  root: string,
  {
    branch,
    base,
    head,
    remoteHost,
  }: {
    branch: string;
    base: Pick<GitCheckoutContext, "owner" | "repo">;
    head: ReturnType<typeof readCheckoutHead>;
    remoteHost: string;
  },
): Promise<NonNullable<GitCheckoutContext["forkHeadCandidates"]>> {
  const candidates: NonNullable<GitCheckoutContext["forkHeadCandidates"]> = [];
  if (!head?.refsBase) {
    return candidates;
  }
  const seen = new Set([`${base.owner}/${base.repo}`.toLowerCase()]);
  let remotes: string[];
  try {
    remotes = readGitBranchTrackingRemotes(head.refsBase, branch);
  } catch {
    return candidates;
  }
  for (const remote of remotes) {
    if (candidates.length === MAX_FORK_HEAD_CANDIDATES) {
      break;
    }
    if (remote === "origin") {
      continue;
    }
    const url = await gitOutput(root, ["remote", "get-url", remote]);
    const fork = url ? parseGitHubRemoteUrl(url, remoteHost) : null;
    if (!fork) {
      continue;
    }
    const identity = `${fork.owner}/${fork.repo}`.toLowerCase();
    if (seen.has(identity)) {
      continue;
    }
    seen.add(identity);
    candidates.push(fork);
  }
  return candidates;
}

const BRANCH_CREATED_REFLOG =
  /^[0-9a-f]+ [0-9a-f]+ [^\n\t]*> (\d+) [+-]\d{4}\tbranch: Created from (\S+)\n/u;

function readBranchStartedAt(
  refsBase: string,
  branch: string,
  defaultBranch: string,
): number | undefined {
  try {
    const [, seconds, start] =
      BRANCH_CREATED_REFLOG.exec(
        readGitMetadataPrefix(nodePath.join(refsBase, "logs/refs/heads", branch), 1024),
      ) ?? [];
    const defaultRefs = [
      defaultBranch,
      `origin/${defaultBranch}`,
      `refs/heads/${defaultBranch}`,
      `refs/remotes/origin/${defaultBranch}`,
    ];
    return seconds && start && defaultRefs.includes(start) ? Number(seconds) * 1000 : undefined;
  } catch {
    return undefined;
  }
}

export async function readCheckoutGitContext(
  {
    root: cwd,
    workspaceRoot,
    githubHost = "github.com",
  }: GitReadOperations["checkout.context"]["input"],
  discovery?: GitCheckoutDiscovery,
): Promise<GitReadOperations["checkout.context"]["output"]> {
  const checkout = await readSessionGitCheckout({ cwd, workspaceRoot }, discovery);
  if (!checkout) {
    return null;
  }
  const { root } = checkout;
  const head = readCheckoutHead(root);
  const branch =
    head?.branch === null
      ? "HEAD"
      : (head?.branch ??
        (await gitOutput(root, ["branch", "--show-current"])) ??
        (await gitOutput(root, ["rev-parse", "--abbrev-ref", "HEAD"])));
  if (!branch) {
    return null;
  }
  const remoteUrl = await gitOutput(root, ["remote", "get-url", "origin"]);
  const publicRemote = remoteUrl ? parseGitHubRemoteUrl(remoteUrl) : null;
  const remote = publicRemote ?? (remoteUrl ? parseGitHubRemoteUrl(remoteUrl, githubHost) : null);
  if (!remote) {
    return null;
  }
  const remoteHost = publicRemote ? "github.com" : githubHost;
  const preparedDefaultRef = readDefaultRef(head);
  const defaultRef =
    preparedDefaultRef === undefined
      ? (await gitOutput(root, ["symbolic-ref", "refs/remotes/origin/HEAD"]))?.replace(
          /^refs\/remotes\//,
          "",
        )
      : preparedDefaultRef;
  const defaultBranch = defaultRef?.replace(/^origin\//, "");
  const forkHeadCandidates = canDiscoverAlternateForkHeads(branch, defaultBranch)
    ? await readForkHeadCandidates(root, { branch, base: remote, head, remoteHost })
    : [];
  const branchStartedAt =
    head?.refsBase && defaultBranch && canDiscoverAlternateForkHeads(branch, defaultBranch)
      ? readBranchStartedAt(head.refsBase, branch, defaultBranch)
      : undefined;
  return {
    ...remote,
    ...(!publicRemote ? { host: githubHost } : {}),
    branch: branch === "HEAD" ? null : branch,
    root,
    ...(defaultBranch ? { defaultBranch } : {}),
    ...(forkHeadCandidates.length > 0 ? { forkHeadCandidates } : {}),
    ...(branchStartedAt !== undefined ? { branchStartedAt } : {}),
  };
}

const SHORTSTAT_FILES = /(\d+) files? changed/;
const SHORTSTAT_INSERTIONS = /(\d+) insertion/;
const SHORTSTAT_DELETIONS = /(\d+) deletion/;
const MAX_UNTRACKED_STAT_FILES = 100;
const MAX_UNTRACKED_STAT_BYTES = 512 * 1024;

async function untrackedFileAdditions(root: string, filePath: string): Promise<number> {
  try {
    const { buffer: body } = await readRegularFile({
      filePath: nodePath.resolve(root, filePath),
      maxBytes: MAX_UNTRACKED_STAT_BYTES,
    });
    if (body.length === 0 || body.subarray(0, 8192).includes(0)) {
      return 0;
    }
    let lines = 0;
    for (let index = body.indexOf(10); index !== -1; index = body.indexOf(10, index + 1)) {
      lines += 1;
    }
    return body[body.length - 1] === 10 ? lines : lines + 1;
  } catch {
    return 0;
  }
}

async function untrackedStats(
  root: string,
  cwd: string,
): Promise<{ additions: number; files: number }> {
  const listing = await runPullRequestGit(root, (await untrackedListing(root, cwd)).args);
  const output = requireGitCommandOutput("git ls-files", listing);
  let additions = 0;
  let files = 0;
  for (let start = 0; start < output.length;) {
    const separator = output.indexOf("\0", start);
    const end = separator < 0 ? output.length : separator;
    if (end > start && ++files <= MAX_UNTRACKED_STAT_FILES) {
      additions += await untrackedFileAdditions(root, output.slice(start, end));
    }
    start = end + 1;
  }
  return { additions, files };
}

const PROMISOR_CONFIG_PATTERN = /\b(?:promisor|partialclone|include|includeif)\b/i;

function hasPromisorRepository(root: string): boolean {
  if (
    !canReadGitFilesystemRefs() ||
    process.env.GIT_CONFIG_PARAMETERS ||
    process.env.GIT_CONFIG_COUNT ||
    process.env.GIT_OBJECT_DIRECTORY ||
    process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES
  ) {
    return true;
  }
  try {
    const metadata = readGitMetadataDirectories(root);
    if (!metadata) {
      return true;
    }
    const { gitDir, commonDir: refsBase } = metadata;
    if (fs.lstatSync(nodePath.join(gitDir, "HEAD"), { throwIfNoEntry: false })?.isSymbolicLink()) {
      return true;
    }
    if (fs.existsSync(nodePath.join(refsBase, "objects/info/alternates"))) {
      return true;
    }
    const packDir = nodePath.join(refsBase, "objects/pack");
    if (
      fs.existsSync(packDir) &&
      fs.readdirSync(packDir).some((name) => name.endsWith(".promisor"))
    ) {
      return true;
    }
    const configPaths = [
      nodePath.join(refsBase, "config"),
      nodePath.join(gitDir, "config.worktree"),
    ];
    for (const configPath of configPaths) {
      if (!fs.lstatSync(configPath, { throwIfNoEntry: false })) {
        continue;
      }
      if (PROMISOR_CONFIG_PATTERN.test(readGitMetadataFile(configPath).toString("utf8"))) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

async function diffStatsAgainst(
  root: string,
  cwd: string,
  base: string,
  refreshIndex: boolean,
): Promise<{ additions: number; deletions: number; changedFiles: number } | null> {
  try {
    if (hasPromisorRepository(root)) {
      const inventory = await runPullRequestGit(root, [
        "-c",
        "diff.autoRefreshIndex=false",
        "diff",
        "--raw",
        "--no-abbrev",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "-z",
        base,
        "--",
      ]);
      const raw = requireGitCommandOutput("git diff --raw", inventory);
      if (raw.length === 0) {
        const untracked = await untrackedStats(root, cwd);
        return {
          additions: untracked.additions,
          deletions: 0,
          changedFiles: untracked.files,
        };
      }
      const objects = new Set<string>();
      const fields = raw.split("\0");
      for (let i = 0; i < fields.length - 1; i += 2) {
        const [oldMode, newMode, oldObject, newObject] = fields[i]!.slice(1).split(" ");
        for (const [mode, object] of [
          [oldMode, oldObject],
          [newMode, newObject],
        ]) {
          if (mode !== "160000" && object && !/^0+$/u.test(object)) {
            objects.add(object);
          }
        }
      }
      if (objects.size > 0) {
        const input = `${[...objects].join("\n")}\n`;
        const available = await runPullRequestGit(
          root,
          ["cat-file", "--batch-check=%(objectname)"],
          {
            input,
          },
        );
        if (requireGitCommandOutput("git cat-file", available) !== input) {
          return null;
        }
      }
    }
    const [result, untracked] = await Promise.all([
      runPullRequestGit(root, [
        "-c",
        `diff.autoRefreshIndex=${refreshIndex}`,
        "diff",
        "--shortstat",
        "--no-ext-diff",
        "--no-textconv",
        base,
      ]),
      untrackedStats(root, cwd),
    ]);
    const summary = requireGitCommandOutput("git diff --shortstat", result).trim();
    return {
      additions: Number(SHORTSTAT_INSERTIONS.exec(summary)?.[1] ?? 0) + untracked.additions,
      deletions: Number(SHORTSTAT_DELETIONS.exec(summary)?.[1] ?? 0),
      changedFiles: Number(SHORTSTAT_FILES.exec(summary)?.[1] ?? 0) + untracked.files,
    };
  } catch (error) {
    if (error instanceof GitCommandTimeoutError) {
      throw error;
    }
    return null;
  }
}

export async function readPullRequestBranchComparison(
  input: GitWorkerOperations["pull-request.branch-comparison"]["input"],
): Promise<GitWorkerOperations["pull-request.branch-comparison"]["output"]> {
  const landing = await resolveBranchLanding(input.root, input);
  const creatable =
    (!landing.hasLandedPullRequest || landing.provenNewPushedWork) &&
    Boolean(input.defaultBranch) &&
    landing.pushedSha !== null &&
    (!landing.defaultSha ||
      !(await isAncestor(input.root, landing.pushedSha, landing.defaultSha, () => {
        landing.complete = false;
      })));
  return {
    complete: landing.complete,
    statsBase: landing.statsBase,
    equalPushedTips:
      landing.defaultSha !== null &&
      landing.defaultSha === landing.pushedSha &&
      landing.statsBase === landing.defaultSha,
    creatable,
  };
}

export async function readPullRequestBranchFacts(
  input: GitWorkerOperations["pull-request.branch-facts"]["input"],
): Promise<GitReadOperations["pull-request.branch-facts"]["output"]> {
  const { comparison } = input;
  const stats = comparison.statsBase
    ? await diffStatsAgainst(
        input.root,
        input.sourceCwd ?? input.root,
        comparison.statsBase,
        input.refreshIndex === true,
      )
    : null;
  const creatable = comparison.creatable && !(stats !== null && comparison.equalPushedTips);
  return !creatable && !(stats && stats.changedFiles > 0) ? undefined : { creatable, stats };
}
