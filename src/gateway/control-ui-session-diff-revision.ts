import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { unavailableDiffRevision, type DiffReadTiming } from "../infra/diff-read-timing.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import { createGitCommandError } from "../infra/git-exec.js";
import type { GitReadOperations } from "../infra/git-read-operations.js";
import { readGitMetadataPrefix } from "../infra/git-root.js";
import { untrackedListing } from "../infra/git-untracked-listing.js";
import { gitFilesystemEnvironmentRevision } from "../infra/git-worker-context.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import {
  readSessionGitDiffMetadata,
  runSessionGitDiscovery,
} from "../sessions/session-git-checkout.js";
import { gitOutput } from "./control-ui-session-prs-landing.js";

type GitInstallationFiles = { revision: string; config: string[]; attributes: string[] };
let gitInstallationFiles:
  | { key: string; promise: Promise<GitInstallationFiles | null> }
  | undefined;
const smallDiffRevisions = new Map<
  string,
  {
    fingerprint: string;
    revision: NonNullable<GitReadOperations["checkout.revision"]["output"]>;
  }
>();

export async function readGitInstallationFiles(
  root: string,
  environment: string,
  gitSearchPath?: string,
): Promise<GitInstallationFiles | null> {
  const executable = resolveExecutablePath("git", {
    cwd: root,
    useCache: false,
    env: gitSearchPath === undefined ? process.env : { PATH: gitSearchPath },
  });
  if (!executable) {
    return null;
  }
  const binary = fs.realpathSync(executable);
  const stat = fs.statSync(binary, { bigint: true });
  const key = JSON.stringify([
    environment,
    binary,
    ...[stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String),
  ]);
  if (gitInstallationFiles?.key !== key) {
    const promise = Promise.allSettled(
      ["GIT_CONFIG_SYSTEM", "GIT_ATTR_SYSTEM"].map(async (variable) => {
        const result = await runSessionGitDiscovery(root, ["var", variable], {
          maxOutputBytes: 64 * 1024,
          terminateOnOutputLimit: true,
        });
        if (result.termination !== "exit") {
          throw createGitCommandError("git var", result);
        }
        if (result.code === 1 && !result.stdout.trim() && !result.stderr.trim()) {
          return [];
        }
        const paths = result.stdout.replace(/\n$/, "").split("\n").filter(Boolean);
        return result.code === 0 &&
          !result.stdoutTruncatedBytes &&
          paths.every((file) => nodePath.isAbsolute(file))
          ? paths
          : null;
      }),
    ).then((probes) => {
      const [config, attributes] = probes.map((probe) => {
        if (probe.status === "rejected") {
          throw probe.reason;
        }
        return probe.value;
      });
      return config && attributes ? { revision: key, config, attributes } : null;
    });
    gitInstallationFiles = { key, promise };
  }
  const entry = gitInstallationFiles;
  let files: GitInstallationFiles | null = null;
  try {
    files = await entry.promise;
    return files;
  } finally {
    if (!files && gitInstallationFiles === entry) {
      gitInstallationFiles = undefined;
    }
  }
}

export async function readCheckoutDiffRevision(
  cwd: string,
  {
    paths: previousPaths = [],
    summaryOnly = false,
    refreshIndex = false,
    workspaceRoot,
    checkWorkspaceGitDir,
  }: Pick<
    GitReadOperations["checkout.revision"]["input"],
    "paths" | "summaryOnly" | "refreshIndex" | "workspaceRoot" | "checkWorkspaceGitDir"
  > = {},
  timing?: DiffReadTiming,
): Promise<GitReadOperations["checkout.revision"]["output"]> {
  const environment = createHash("sha256")
    .update(
      JSON.stringify(
        Object.entries(process.env)
          .filter(([key]) => /^(GIT_|HOME$|XDG_CONFIG_HOME$|PATH$|SUDO_UID$)/i.test(key))
          .toSorted(([left], [right]) => left.localeCompare(right)),
      ),
    )
    .digest("hex");
  if (environment !== gitFilesystemEnvironmentRevision()) {
    return unavailableDiffRevision(timing, "no-revision-environment");
  }
  if (process.platform === "win32") {
    return unavailableDiffRevision(timing, "no-revision-platform");
  }
  const directories = readSessionGitDiffMetadata({ cwd, workspaceRoot, checkWorkspaceGitDir });
  if (!directories) {
    return unavailableDiffRevision(timing, "no-revision-metadata");
  }
  const { physicalRoot: root, gitDir, commonDir, workspaceGitDir } = directories;
  const hash = createHash("sha256").update(environment);
  if (workspaceGitDir !== undefined) {
    hash.update(JSON.stringify(workspaceGitDir));
  }
  let remaining = 10_000;
  const oversized = () => {
    if (timing) {
      timing.revisionUnavailableReason = "oversized";
    }
    throw new Error("Checkout diff revision exceeds its metadata budget");
  };
  const readStat = (file: string) => {
    if (--remaining < 0) {
      oversized();
    }
    return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  };
  const observe = (file: string, allowSymlink = false, target = hash, identityOnly = false) => {
    const stat = readStat(file);
    if (stat?.isSymbolicLink() && !allowSymlink) {
      unavailableDiffRevision(timing, "no-revision-symlink");
      throw new Error("Indirect Git metadata requires a fresh diff");
    }
    target.update(
      JSON.stringify([
        file,
        ...(stat
          ? (identityOnly && stat.isDirectory()
              ? [stat.dev, stat.ino]
              : [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs]
            ).map(String)
          : []),
      ]),
    );
    return stat;
  };
  const entries = (directory: string) => {
    const handle = fs.opendirSync(directory);
    const children: fs.Dirent[] = [];
    try {
      for (let entry; (entry = handle.readSync());) {
        if (children.length >= remaining) {
          oversized();
        }
        children.push(entry);
      }
    } finally {
      handle.closeSync();
    }
    return children;
  };
  const walk = (directory: string) => {
    if (!observe(directory)?.isDirectory()) {
      return;
    }
    const pendingDirectories = [directory];
    const files: string[] = [];
    for (const parent of pendingDirectories) {
      for (const entry of entries(parent)) {
        const file = nodePath.join(parent, entry.name);
        if (files.push(file) > remaining) {
          oversized();
        }
        if (entry.isDirectory()) {
          pendingDirectories.push(file);
        }
      }
    }
    for (const file of files.toSorted()) {
      observe(file);
    }
  };
  for (const file of directories.paths) {
    observe(file, false, hash, true);
  }
  const home = process.env.HOME ?? os.homedir();
  const xdg = process.env.XDG_CONFIG_HOME ?? nodePath.join(home, ".config");
  const installation = await readGitInstallationFiles(root, environment);
  if (!installation) {
    return unavailableDiffRevision(timing, "no-revision-git-installation");
  }
  hash.update(installation.revision);
  const configFiles = [
    nodePath.join(commonDir, "config"),
    nodePath.join(gitDir, "config.worktree"),
    ...(process.env.GIT_CONFIG_GLOBAL
      ? [process.env.GIT_CONFIG_GLOBAL]
      : [nodePath.join(home, ".gitconfig"), nodePath.join(xdg, "git/config")]),
    ...installation.config,
  ];
  let hasExcludesFile = false;
  let hasSparseCheckoutConfig = false;
  for (const file of configFiles) {
    if (!nodePath.isAbsolute(file)) {
      return unavailableDiffRevision(timing, "no-revision-config");
    }
    if (file === os.devNull) {
      continue;
    }
    const stat = observe(file);
    if (!stat) {
      continue;
    }
    if (!stat.isFile() || stat.size > 1_048_576n) {
      return unavailableDiffRevision(timing, "no-revision-config");
    }
    const config = readGitMetadataPrefix(file, Number(stat.size));
    if (/\[\s*(?:include|filter)|(?:attributesfile|worktree|orderfile)\s*=/i.test(config)) {
      return unavailableDiffRevision(timing, "no-revision-config");
    }
    hasExcludesFile ||= /excludesfile\s*=/i.test(config);
    hasSparseCheckoutConfig ||= /sparsecheckout/i.test(config);
  }
  const indexPath = nodePath.join(gitDir, "index");
  if (summaryOnly && !hasSparseCheckoutConfig && readStat(indexPath)?.isFile()) {
    try {
      await using file = await fs.promises.open(indexPath, "r");
      const header = Buffer.allocUnsafe(12);
      const { bytesRead } = await file.read(header, 0, 12, 0);
      if (
        bytesRead === 12 &&
        header.toString("ascii", 0, 4) === "DIRC" &&
        header.readUInt32BE(8) > remaining
      ) {
        return unavailableDiffRevision(timing, "oversized");
      }
    } catch {}
  }
  if (hasExcludesFile) {
    const excludes = await runSessionGitDiscovery(root, [
      "config",
      "--null",
      "--path",
      "--get",
      "core.excludesFile",
    ]);
    if (excludes.code !== 0 || excludes.termination !== "exit" || excludes.stdoutTruncatedBytes) {
      return unavailableDiffRevision(timing, "no-revision-config");
    }
    const file = excludes.stdout.replace(/\0$/, "");
    if (file) {
      observe(nodePath.resolve(root, file));
    }
  }
  for (const file of ["attributes", "ignore"]) {
    observe(nodePath.join(xdg, "git", file));
  }
  for (const file of installation.attributes) {
    observe(file);
  }
  for (const directory of new Set([gitDir, commonDir])) {
    if (observe(nodePath.join(directory, "reftable"))) {
      return unavailableDiffRevision(timing, "no-revision-reftable");
    }
    for (const file of ["commondir", "packed-refs", "shallow"]) {
      observe(nodePath.join(directory, file));
    }
    for (const child of ["refs", "info"]) {
      walk(nodePath.join(directory, child));
    }
  }
  const objects = nodePath.join(commonDir, "objects");
  if (observe(nodePath.join(objects, "info/alternates"))) {
    return unavailableDiffRevision(timing, "no-revision-alternates");
  }
  if (observe(objects)?.isDirectory()) {
    for (const child of entries(objects)
      .map((entry) => entry.name)
      .toSorted()) {
      observe(nodePath.join(objects, child));
    }
  }
  const semanticBudget = remaining;
  const fingerprint = (() => {
    try {
      if (
        !summaryOnly &&
        !hasSparseCheckoutConfig &&
        (readStat(nodePath.join(gitDir, "index"))?.size ?? 0n) > 1_048_576n
      ) {
        return undefined;
      }
      const files = [root];
      const pending = [root];
      let hasNestedRepository = false;
      for (const parent of pending) {
        const children = entries(parent);
        if (parent !== root && children.some((entry) => entry.name === ".git")) {
          hasNestedRepository = true;
          continue;
        }
        for (const entry of children) {
          if (entry.name === ".git") {
            continue;
          }
          const file = nodePath.join(parent, entry.name);
          if (files.push(file) > remaining - 2) {
            oversized();
          }
          if (entry.isDirectory()) {
            pending.push(file);
          }
        }
      }
      if (hasNestedRepository) {
        return undefined;
      }
      const stamp = hash.copy();
      observe(nodePath.join(gitDir, "HEAD"), false, stamp);
      observe(nodePath.join(gitDir, "index"), false, stamp);
      for (const file of files.toSorted()) {
        observe(file, true, stamp);
      }
      return stamp.digest("hex");
    } catch (error) {
      return unavailableDiffRevision(timing, undefined, error);
    }
  })();
  remaining = semanticBudget;
  if (fingerprint === null && summaryOnly) {
    return null;
  }
  const memoKey = JSON.stringify([
    root,
    cwd,
    environment,
    summaryOnly,
    refreshIndex,
    previousPaths.toSorted(),
  ]);
  const memo = smallDiffRevisions.get(memoKey);
  smallDiffRevisions.delete(memoKey);
  if (fingerprint && memo?.fingerprint === fingerprint) {
    smallDiffRevisions.set(memoKey, memo);
    return memo.revision;
  }
  const limits = { maxOutputBytes: 1024 * 1024, terminateOnOutputLimit: true };
  const listing = await untrackedListing(root, cwd);
  const [status, untracked] = await Promise.all([
    runSessionGitDiscovery(
      root,
      [
        ...(refreshIndex ? [] : ["--no-optional-locks"]),
        "status",
        "--porcelain=v2",
        "--branch",
        "--no-ahead-behind",
        listing.prunes ? "--untracked-files=no" : "--untracked-files=all",
        "--ignore-submodules=none",
        "--no-renames",
        "-z",
      ],
      limits,
    ),
    listing.prunes ? runSessionGitDiscovery(root, listing.args, limits) : undefined,
  ]);
  const results = untracked ? [status, untracked] : [status];
  if (results.some((result) => result.stdoutTruncatedBytes || result.outputLimitExceeded)) {
    oversized();
  }
  if (
    results.some(
      (result) =>
        result.code !== 0 || result.termination !== "exit" || result.stdout.includes("\uFFFD"),
    )
  ) {
    return unavailableDiffRevision(timing, "no-revision-status");
  }
  const head = createHash("sha256");
  const index = createHash("sha256");
  const untrackedSet = createHash("sha256");
  const worktreeMtime = createHash("sha256");
  const paths = new Set<string>();
  const untrackedPaths: string[] = [];
  for (const file of untracked?.stdout.split("\0").filter(Boolean) ?? []) {
    untrackedSet.update(file).update("\0");
    untrackedPaths.push(file);
    paths.add(file);
    observe(nodePath.join(root, file), true, worktreeMtime);
  }
  let cleanHead: string | undefined;
  for (const record of status.stdout.split("\0").filter(Boolean)) {
    if (record.startsWith("# ")) {
      head.update(record).update("\0");
      if (/^# branch\.oid (?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(record)) {
        cleanHead = record.slice("# branch.oid ".length);
      }
      continue;
    }
    let file: string;
    if (record.startsWith("? ")) {
      file = record.slice(2);
      untrackedSet.update(file).update("\0");
      untrackedPaths.push(file);
    } else {
      const entry = /^1 (..) (....) (\d+) (\d+) (\d+) ([a-f0-9]+) ([a-f0-9]+) (.*)$/su.exec(record);
      if (!entry) {
        return unavailableDiffRevision(timing, "no-revision-unmerged");
      }
      file = entry[8]!;
      if (entry[2] !== "N...") {
        const submoduleHead = await gitOutput(nodePath.join(root, file), [
          "rev-parse",
          "--verify",
          "HEAD",
        ]);
        if (!submoduleHead) {
          return unavailableDiffRevision(timing, "no-revision-submodule");
        }
        worktreeMtime.update(submoduleHead);
      }
      if (entry[1]![0] !== ".") {
        index.update(JSON.stringify([file, entry[1]![0], entry[4], entry[7]]));
      }
      worktreeMtime.update(JSON.stringify([file, entry[1]![1], entry[2], entry[5]]));
    }
    paths.add(file);
    observe(nodePath.join(root, file), true, worktreeMtime);
  }
  const worktreeStatus = cleanHead
    ? { root, head: cleanHead, clean: paths.size === 0, untrackedPaths }
    : undefined;
  for (const file of previousPaths.toSorted()) {
    if (!paths.has(file)) {
      const stat = readStat(nodePath.join(root, file));
      hash.update(JSON.stringify([file, stat?.mode.toString(), stat?.nlink.toString()]));
      paths.add(file);
    }
  }
  const attributes = new Set([nodePath.join(root, ".gitattributes")]);
  for (const file of paths) {
    let directory = nodePath.dirname(nodePath.join(root, file));
    while (directory !== root && directory.startsWith(`${root}${nodePath.sep}`)) {
      attributes.add(nodePath.join(directory, ".gitattributes"));
      directory = nodePath.dirname(directory);
    }
  }
  for (const file of [...attributes].toSorted()) {
    observe(file);
  }
  const revision = {
    key: JSON.stringify({
      head: head.digest("hex"),
      index: index.digest("hex"),
      untrackedSet: untrackedSet.digest("hex"),
      worktreeMtime: worktreeMtime.digest("hex"),
      metadata: hash.digest("hex"),
    }),
    ...(worktreeStatus ? { worktreeStatus } : {}),
  };
  if (fingerprint) {
    smallDiffRevisions.set(memoKey, { fingerprint, revision });
    pruneMapToMaxSize(smallDiffRevisions, 64);
  }
  return revision;
}
