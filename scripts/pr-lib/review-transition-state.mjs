import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { isDirectRunUrl } from "../lib/direct-run.mjs";

const [source, target] = process.argv.slice(2);
const readBuffer = Buffer.alloc(128 * 1024);

function git(...args) {
  const output = execFileSync(
    process.env.OPENCLAW_PR_GIT || process.env.GIT_EXEC || "git",
    ["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...args],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  // Git emits filenames, so an initial U+FEFF belongs to the first path.
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output);
}

function* eachRecord(...args) {
  const output = git(...args);
  let start = 0;
  while (start < output.length) {
    const nul = output.indexOf("\0", start);
    const end = nul < 0 ? output.length : nul;
    if (end > start) {
      yield output.slice(start, end);
    }
    start = end + 1;
  }
}

function records(...args) {
  return [...eachRecord(...args)];
}

function tree(commit) {
  const entries = new Map();
  for (const record of eachRecord("ls-tree", "-r", "-z", commit)) {
    const match = /^([0-7]{6}) (?:blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(record);
    if (!match) {
      throw new Error("Invalid transition tree entry");
    }
    entries.set(match[3], `${match[1]} ${match[2]}`);
  }
  return entries;
}

function mergeResolveUndoCandidate() {
  const merge = git("rev-list", "--first-parent", "--merges", "-n", "1", source).trim();
  const parents = merge
    ? (git("cat-file", "-p", merge)
        .split("\n\n", 1)[0]
        .match(/^parent [a-f0-9]{40}$/gm) ?? [])
    : [];
  if (parents.length !== 2) {
    return undefined;
  }
  const parentIds = parents.map((parent) => parent.slice(7));
  let bases;
  try {
    bases = git("merge-base", "--all", ...parentIds)
      .trim()
      .split("\n")
      .filter(Boolean);
  } catch (error) {
    if (error.status === 1) {
      return undefined;
    }
    throw error;
  }
  return bases.length === 1 ? { commits: [bases[0], ...parentIds], resolution: merge } : undefined;
}

function singleParentCommits(...args) {
  return records(
    "log",
    "-z",
    "--date=raw",
    "--format=%H%n%P%n%an%n%ae%n%ad%n%B",
    "--no-merges",
    ...args,
  ).flatMap((record) => {
    const match = /^([a-f0-9]{40})\n([a-f0-9]{40})\n([\s\S]*)$/.exec(record);
    return match ? [{ commit: match[1], parent: match[2], identity: match[3] }] : [];
  });
}

function rebaseResolveUndoCandidates() {
  let original;
  try {
    original = git("rev-parse", "--verify", "-q", "ORIG_HEAD^{commit}").trim();
  } catch {
    return [];
  }
  const originals = singleParentCommits(original, `^${source}`);
  const rewrites = singleParentCommits("--first-parent", source, `^${original}`);
  return originals.flatMap((commit) =>
    rewrites
      .filter((rewrite) => rewrite.identity === commit.identity)
      .map((rewrite) => ({
        commits: [commit.parent, rewrite.parent, commit.commit],
        resolution: rewrite.commit,
      })),
  );
}

// Admit committed stage-0 state bound to the latest first-parent merge or an
// ORIG_HEAD rebase pick with preserved author/message identity. Unknown, edited,
// or ambiguous conflict metadata still belongs to the operator.
function committedResolveUndo(from, index) {
  const undo = records("ls-files", "--resolve-undo", "-z");
  if (undo.length === 0) {
    return [];
  }
  const cache = new Map();
  function entry(commit, pathname) {
    const key = `${commit}\0${pathname}`;
    if (!cache.has(key)) {
      const [record] = eachRecord(
        "--literal-pathspecs",
        "ls-tree",
        "-z",
        "--full-tree",
        commit,
        "--",
        pathname,
      );
      const match =
        record && /^([0-7]{6}) (blob|commit|tree) ([a-f0-9]{40})\t([\s\S]+)$/.exec(record);
      if (record && !match) {
        throw new Error("Invalid transition tree entry");
      }
      cache.set(key, match ? (match[2] === "tree" ? null : `${match[1]} ${match[3]}`) : undefined);
    }
    return cache.get(key);
  }
  const renameCache = new Map();
  function renamedSource(commit, resolution, pathname) {
    const key = `${commit}\0${resolution}`;
    if (!renameCache.has(key)) {
      const changes = records(
        "diff-tree",
        "-r",
        "--no-commit-id",
        "--name-status",
        "-z",
        "--no-ext-diff",
        "--no-textconv",
        "--find-renames",
        "--diff-filter=R",
        commit,
        resolution,
      );
      const renames = new Map();
      for (let offset = 0; offset < changes.length; offset += 3) {
        const [kind, previous, next] = changes.slice(offset, offset + 3);
        if (!/^R\d+$/.test(kind ?? "") || !previous || !next) {
          throw new Error("Invalid transition rename entry");
        }
        renames.set(next, renames.has(next) ? null : previous);
      }
      renameCache.set(key, renames);
    }
    // Ambiguous or heavily rewritten renames that Git cannot detect stay unowned.
    return renameCache.get(key).get(pathname);
  }
  const paths = new Map();
  for (const record of undo) {
    const match = /^([0-7]{6}) ([a-f0-9]{40}) ([123])\t([\s\S]+)$/.exec(record);
    if (!match) {
      throw new Error("Invalid transition resolve-undo entry");
    }
    const [, mode, oid, stage, pathname] = match;
    const entries = paths.get(pathname) ?? new Map();
    entries.set(Number(stage), `${mode} ${oid}`);
    paths.set(pathname, entries);
  }
  const merge = mergeResolveUndoCandidate();
  let rebases;
  for (const [pathname, entries] of paths) {
    const matches = (candidate) =>
      candidate.commits.every((commit, offset) => {
        const expected = entries.get(offset + 1);
        if (entry(commit, pathname) === expected) {
          return true;
        }
        const previous = renamedSource(commit, candidate.resolution, pathname);
        return typeof previous === "string" && entry(commit, previous) === expected;
      });
    if (
      index.get(pathname) !== from.get(pathname) ||
      !((merge && matches(merge)) || (rebases ??= rebaseResolveUndoCandidates()).some(matches))
    ) {
      throw new Error(`Unowned transition resolve-undo entry ${JSON.stringify(pathname)}`);
    }
  }
  return paths.keys();
}

function stat(pathname) {
  try {
    return fs.lstatSync(pathname);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return undefined;
    }
    throw error;
  }
}

export function worktreeEntry(pathname) {
  const parts = pathname.split("/");
  // A source file/symlink can occupy a target directory. Never follow it to
  // inspect target descendants outside the worktree.
  for (let count = 1; count < parts.length; count += 1) {
    if (!stat(parts.slice(0, count).join("/"))?.isDirectory()) {
      return undefined;
    }
  }
  const before = stat(pathname);
  if (!before || before.isDirectory()) {
    return undefined;
  }
  const mode = before.isSymbolicLink()
    ? "120000"
    : before.isFile()
      ? before.mode & 0o100
        ? "100755"
        : "100644"
      : undefined;
  if (!mode) {
    throw new Error(`Unsupported working-tree entry ${JSON.stringify(pathname)}`);
  }
  const hash = createHash("sha1");
  if (before.isSymbolicLink()) {
    const bytes = fs.readlinkSync(pathname, { encoding: "buffer" });
    hash.update(`blob ${bytes.length}\0`).update(bytes);
  } else {
    hash.update(`blob ${before.size}\0`);
    const fd = fs.openSync(pathname, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const opened = fs.fstatSync(fd);
      if (opened.dev !== before.dev || opened.ino !== before.ino) {
        throw new Error("Transition file changed while opening");
      }
      let count;
      while ((count = fs.readSync(fd, readBuffer, 0, readBuffer.length, null)) > 0) {
        hash.update(readBuffer.subarray(0, count));
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  const after = stat(pathname);
  if (
    !after ||
    ["dev", "ino", "mode", "size", "mtimeMs", "ctimeMs"].some((key) => before[key] !== after[key])
  ) {
    throw new Error(`Transition file changed while reading ${JSON.stringify(pathname)}`);
  }
  return `${mode} ${hash.digest("hex")}`;
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  try {
    if (
      process.argv.length !== 4 ||
      !/^[a-f0-9]{40}$/.test(source) ||
      !/^[a-f0-9]{40}$/.test(target)
    ) {
      throw new Error("Invalid transition endpoints");
    }
    const from = tree(source);
    const to = source === target ? from : tree(target);
    const index = new Map();
    let hasHiddenEntries = false;
    for (const record of eachRecord("ls-files", "--stage", "-v", "-z")) {
      const match = /^. ([0-7]{6} [a-f0-9]{40}) 0\t([\s\S]+)$/.exec(record);
      if (!match) {
        throw new Error("Unmerged transition index");
      }
      hasHiddenEntries ||= record[0] !== "H";
      index.set(match[2], match[1]);
    }
    // Intent-to-add has a normal H tag and can match an empty endpoint blob.
    // Compare both Git views; retain all hidden flags and conflict metadata on refusal.
    const indexDiff = [
      "diff",
      "--cached",
      "--raw",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "-z",
    ];
    if (
      hasHiddenEntries ||
      git(...indexDiff, "--ita-visible-in-index", source) !==
        git(...indexDiff, "--ita-invisible-in-index", source)
    ) {
      throw new Error("Transition index contains hidden or unsupported entries");
    }
    const inspect = new Set([
      ...committedResolveUndo(from, index),
      ...eachRecord(
        "-c",
        "core.filemode=true",
        "-c",
        "core.ignoreStat=false",
        "diff-files",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--name-only",
        "-z",
      ),
    ]);
    const paths = new Set(from.keys());
    if (to !== from) {
      to.forEach((_, pathname) => paths.add(pathname));
    }
    index.forEach((_, pathname) => paths.add(pathname));
    for (const pathname of paths) {
      const entry = index.get(pathname);
      if (entry !== from.get(pathname) && entry !== to.get(pathname)) {
        throw new Error(
          `Index entry ${JSON.stringify(pathname)} is neither its journaled source nor target entry`,
        );
      }
      if (from.get(pathname) !== to.get(pathname)) {
        inspect.add(pathname);
      }
    }
    for (const pathname of eachRecord("ls-files", "--others", "--exclude-standard", "-z")) {
      if (pathname === ".local" || pathname.startsWith(".local/")) {
        continue;
      }
      if (!from.has(pathname) && !to.has(pathname)) {
        throw new Error(
          `Untracked entry ${JSON.stringify(pathname)} is not owned by the transition`,
        );
      }
      inspect.add(pathname);
    }
    for (const pathname of inspect) {
      const entry = worktreeEntry(pathname);
      if (entry !== from.get(pathname) && entry !== to.get(pathname)) {
        throw new Error(
          `Working-tree entry ${JSON.stringify(pathname)} is neither its journaled source nor target entry`,
        );
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
