import { isUtf8 } from "node:buffer";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reportLimitViolations } from "./check-limits.mts";

export type RatchetCountDelta = { allowed: number; current: number; entry: string };

const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const compareEntries = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export function parseRatchetArgs(argv: string[]) {
  const args: { base?: string; mergeBase: boolean; prune: boolean; staged: boolean } = {
    mergeBase: true,
    prune: false,
    staged: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--prune") {
      args.prune = true;
      continue;
    }
    if (arg === "--staged") {
      args.staged = true;
      continue;
    }
    if (arg === "--no-merge-base") {
      args.mergeBase = false;
      continue;
    }
    if (arg === "--base" && argv[index + 1]) {
      args.base = argv[index + 1];
      index += 1;
      continue;
    }
    throw new Error("Unknown or incomplete argument: " + arg);
  }
  if (!args.mergeBase && !args.base) {
    throw new Error("--no-merge-base requires --base <prepared-ref>");
  }
  return args;
}

function readGitText(root: string, args: string[]) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-ratchet-git-"));
  const output = path.join(temporary, "stdout");
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(output, "wx", 0o600);
    execFileSync("git", args, { cwd: root, stdio: ["ignore", descriptor, "ignore"] });
    return fs.readFileSync(output, "utf8");
  } finally {
    if (descriptor !== undefined) {
      fs.closeSync(descriptor);
    }
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function resolvesCommit(root: string, ref: string) {
  try {
    execFileSync("git", ["rev-parse", "--verify", ref + "^{commit}"], {
      cwd: root,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

export function resolveRatchetBase(
  root: string,
  options: { base?: string; staged: boolean; mergeBase?: boolean },
) {
  if (options.mergeBase === false && !options.base) {
    throw new Error("--no-merge-base requires --base <prepared-ref>");
  }
  const resolved =
    options.base ??
    (options.staged ? ["HEAD"] : ["origin/main", "HEAD"]).find((ref) => resolvesCommit(root, ref));
  if (!resolved) {
    return null;
  }
  if (!resolvesCommit(root, resolved)) {
    throw new Error(`Could not resolve ratchet base ref: ${resolved}`);
  }
  if (options.staged || options.mergeBase === false) {
    return resolved;
  }

  try {
    return readGitText(root, ["merge-base", "HEAD", resolved]).trim();
  } catch {
    throw new Error(
      `Could not resolve ratchet merge base for ${resolved}; provide reachable history or --base <prepared-ref> --no-merge-base.`,
    );
  }
}

export function loadRatchetSnapshot<T>(
  root: string,
  baselinePath: string,
  staged: boolean,
  parse: (source: string) => T,
) {
  const source = staged
    ? readGitText(root, ["show", ":" + baselinePath])
    : fs.readFileSync(path.join(root, baselinePath), "utf8");
  return parse(source);
}

export function loadRatchetReference<T>(
  root: string,
  ref: string,
  baselinePath: string,
  parse: (source: string) => T,
) {
  const entry = readGitText(root, ["ls-tree", "--name-only", ref, "--", baselinePath]).trim();
  return entry === baselinePath
    ? parse(readGitText(root, ["show", ref + ":" + baselinePath]))
    : null;
}

export function loadRatchetSources(
  root: string,
  filePaths: string[],
  ref = "",
  captured?: ReadonlyMap<string, string>,
) {
  if (filePaths.length === 0) {
    return new Map<string, string>();
  }
  const sources = new Map(filePaths.map((file) => [file, ""]));
  const objectIds = new Map<string, string>();
  let pending = filePaths;
  // Replacement refs can serve different bytes under the original object name.
  const canReuse =
    captured?.size &&
    ref !== "" &&
    process.env.GIT_REPLACE_REF_BASE === undefined &&
    process.env.GIT_NAMESPACE === undefined &&
    execFileSync("git", ["for-each-ref", "--count=1", "--format=%(refname)", "refs/replace/"], {
      cwd: root,
      maxBuffer: GIT_MAX_BUFFER,
    }).length === 0;
  if (canReuse) {
    const tree = execFileSync("git", ["ls-tree", "-r", "-z", ref], {
      cwd: root,
      maxBuffer: GIT_MAX_BUFFER,
    });
    // Invalid filename bytes must not alias a decoded path to a different blob.
    for (const entry of (isUtf8(tree) ? tree.toString("utf8") : "").split("\0")) {
      const separator = entry.indexOf("\t");
      const file = entry.slice(separator + 1);
      const match = /^[0-7]+ blob ([0-9a-f]{40}|[0-9a-f]{64})$/u.exec(entry.slice(0, separator));
      if (match && sources.has(file)) {
        objectIds.set(file, match[1]!);
      }
    }
    pending = filePaths.filter((file) => {
      const oid = objectIds.get(file);
      const text = captured.get(file);
      if (!oid || text === undefined) {
        return true;
      }
      const hash = createHash(oid.length === 40 ? "sha1" : "sha256")
        .update(`blob ${Buffer.byteLength(text)}\0`)
        .update(text)
        .digest("hex");
      if (hash !== oid) {
        return true;
      }
      sources.set(file, text);
      return false;
    });
  }
  if (pending.length === 0) {
    return sources;
  }
  const output = execFileSync("git", ["cat-file", "--batch", "-z"], {
    cwd: root,
    input:
      pending.map((filePath) => objectIds.get(filePath) ?? ref + ":" + filePath).join("\0") + "\0",
    maxBuffer: GIT_MAX_BUFFER,
  });
  let offset = 0;
  for (const filePath of pending) {
    const headerEnd = output.indexOf(10, offset);
    if (headerEnd < 0) {
      throw new Error("Invalid git cat-file response for " + filePath);
    }
    const header = output.subarray(offset, headerEnd).toString("utf8");
    const size = Number(/^[0-9a-f]+ (?:blob|tree|commit|tag) (\d+)$/u.exec(header)?.[1]);
    if (!Number.isSafeInteger(size)) {
      throw new Error("Could not read " + (ref || "staged") + " source " + filePath);
    }
    const sourceStart = headerEnd + 1;
    const sourceEnd = sourceStart + size;
    if (output[sourceEnd] !== 10) {
      throw new Error("Invalid git cat-file framing for " + filePath);
    }
    sources.set(filePath, output.subarray(sourceStart, sourceEnd).toString("utf8"));
    offset = sourceEnd + 1;
  }
  return sources;
}

export function listRatchetRenames(
  root: string,
  baseRef: string,
  staged: boolean,
  sourceRoots: string[],
  match: "similar" | "exact" = "similar",
) {
  const args = [
    "diff",
    "--name-status",
    "-z",
    match === "exact" ? "--find-renames=100%" : "--find-renames",
  ];
  if (staged) {
    args.push("--cached");
  }
  args.push(baseRef, "--", ...sourceRoots);
  const fields = execFileSync("git", args, { cwd: root, maxBuffer: GIT_MAX_BUFFER })
    .toString("utf8")
    .split("\0");
  const renames: { from: string; to: string }[] = [];
  const deleted = new Set<string>();
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status) {
      break;
    }
    const from = fields[index++];
    if (from && status === "D" && !staged && match === "exact") {
      deleted.add(from);
    }
    if (!status.startsWith("R") && !status.startsWith("C")) {
      continue;
    }
    const to = fields[index++];
    if (status.startsWith("R") && from && to) {
      renames.push({ from, to });
    }
  }
  if (deleted.size) {
    const untracked = execFileSync(
      "git",
      ["ls-files", "--others", "--exclude-standard", "-z", "--", ...sourceRoots],
      { cwd: root, maxBuffer: GIT_MAX_BUFFER },
    )
      .toString("utf8")
      .split("\0");
    for (const to of untracked) {
      if (!to || deleted.has(to) || !fs.lstatSync(path.join(root, to)).isFile()) {
        continue;
      }
      const bytes = fs.readFileSync(path.join(root, to));
      for (const from of deleted) {
        if (
          path.posix.dirname(from) !== path.posix.dirname(to) ||
          fs.existsSync(path.join(root, from))
        ) {
          continue;
        }
        const before = execFileSync("git", ["cat-file", "blob", `${baseRef}:${from}`], {
          cwd: root,
          maxBuffer: GIT_MAX_BUFFER,
        });
        if (bytes.equals(before)) {
          renames.push({ from, to });
          deleted.delete(from);
          break;
        }
      }
    }
  }
  return renames;
}

export function parseRatchetCounts(source: string, baselinePath: string) {
  const counts = new Map<string, number>();
  for (const rawLine of source.split(/\r?\n/u)) {
    if (rawLine === "" || rawLine.startsWith("#")) {
      continue;
    }
    const separator = rawLine.lastIndexOf("\t");
    const entry = rawLine.slice(0, separator);
    const count = Number(rawLine.slice(separator + 1));
    if (separator <= 0 || !Number.isSafeInteger(count) || count <= 0 || counts.has(entry)) {
      throw new Error(`Invalid ${baselinePath} entry: ${rawLine}`);
    }
    counts.set(entry, count);
  }
  return counts;
}

export function parseRatchetScalar(source: string, baselinePath: string) {
  const values = source
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  const value = values[0];
  if (values.length !== 1 || value === undefined || !/^\d+$/u.test(value)) {
    throw new Error(`${baselinePath} must contain exactly one non-negative integer`);
  }
  return Number(value);
}

export function compareRatchetSets(
  current: Iterable<string>,
  allowed: ReadonlySet<string>,
  compare: (left: string, right: string) => number = compareEntries,
) {
  const currentSet = new Set(current);
  return {
    added: [...currentSet].filter((entry) => !allowed.has(entry)).toSorted(compare),
    removed: [...allowed].filter((entry) => !currentSet.has(entry)).toSorted(compare),
  };
}

export function compareRatchetCounts(
  current: ReadonlyMap<string, number>,
  allowed: ReadonlyMap<string, number>,
) {
  return {
    increased: collectRatchetDeltas(current, allowed, true),
    decreased: collectRatchetDeltas(allowed, current, false),
  };
}

function collectRatchetDeltas(
  entries: ReadonlyMap<string, number>,
  counterpart: ReadonlyMap<string, number>,
  increased: boolean,
) {
  return [...entries]
    .flatMap(([entry, count]): RatchetCountDelta[] => {
      const other = counterpart.get(entry) ?? 0;
      return count > other
        ? [{ allowed: increased ? other : count, current: increased ? count : other, entry }]
        : [];
    })
    .toSorted((left, right) => compareEntries(left.entry, right.entry));
}

export function reportsMainRatchets(args: { staged: boolean; prune: boolean }, env = process.env) {
  if (args.staged || args.prune || env.GITHUB_ACTIONS !== "true") {
    return false;
  }
  return env.GITHUB_EVENT_NAME === "pull_request"
    ? env.GITHUB_BASE_REF === "main"
    : (env.GITHUB_EVENT_NAME === "push" || env.GITHUB_EVENT_NAME === "schedule") &&
        env.GITHUB_REF === "refs/heads/main";
}

export function reportRatchetWarnings(
  file: string,
  groups: readonly { entries: readonly string[]; title: string }[],
) {
  reportLimitViolations(
    groups
      .filter(({ entries }) => entries.length > 0)
      .map(({ title, entries }) => ({ file, title, message: entries.join("\n") })),
  );
}

export function reportRatchetFailures(
  groups: readonly { entries: readonly string[]; title: string }[],
  guidance?: string,
) {
  const active = groups.filter((group) => group.entries.length > 0);
  for (const group of active) {
    console.error([group.title, ...group.entries.map((entry) => "  " + entry)].join("\n"));
  }
  if (active.length > 0 && guidance) {
    console.error(guidance);
  }
  return active.length > 0;
}

type PerFileCountRatchetOptions = {
  baselinePath: string;
  baselineHeader: string;
  renameSourceRoots: string[];
  approvedTransfers?: ReadonlyMap<string, number>;
  collectCurrent: (options: { staged: boolean }) => ReadonlyMap<string, number>;
  countAtRef: (ref: string, filePath: string) => number;
  messages: {
    increaseTitle: string;
    expansionTitle: string;
    guidance: string;
    countNoun: string;
    successTitle: string;
  };
};

function formatBaseline(counts: ReadonlyMap<string, number>, header: string) {
  const entries = [...counts]
    .filter(([, count]) => count > 0)
    .toSorted(([left], [right]) => compareEntries(left, right))
    .map(([filePath, count]) => `${filePath}\t${count}`);
  return header + entries.join("\n") + (entries.length > 0 ? "\n" : "");
}

function baselineWithVerifiedRenames(
  baseline: ReadonlyMap<string, number>,
  baseBaseline: ReadonlyMap<string, number>,
  renames: readonly { from: string; to: string }[],
) {
  const allowed = new Map(baseBaseline);
  for (const { from, to } of renames) {
    const oldCount = baseBaseline.get(from);
    const newCount = baseline.get(to);
    if (
      oldCount !== undefined &&
      newCount !== undefined &&
      newCount <= oldCount &&
      !baseline.has(from)
    ) {
      allowed.delete(from);
      allowed.set(to, oldCount);
    }
  }
  return allowed;
}

function allowanceWithExistingBaseCounts(
  baseRef: string,
  proposed: ReadonlyMap<string, number>,
  allowed: ReadonlyMap<string, number>,
  countAtRef: PerFileCountRatchetOptions["countAtRef"],
) {
  const effective = new Map(allowed);
  for (const [filePath, count] of proposed) {
    const allowedCount = effective.get(filePath) ?? 0;
    if (count <= allowedCount) {
      continue;
    }
    try {
      effective.set(filePath, Math.max(allowedCount, countAtRef(baseRef, filePath)));
    } catch {}
  }
  return effective;
}

function formatDeltas(entries: RatchetCountDelta[], comparison: ">" | "<") {
  return entries.map((entry) => `${entry.entry}: ${entry.current} ${comparison} ${entry.allowed}`);
}

function totalCount(counts: ReadonlyMap<string, number>) {
  return [...counts.values()].reduce((total, count) => total + count, 0);
}

export function runPerFileCountRatchet(
  root: string,
  argv: string[],
  options: PerFileCountRatchetOptions,
) {
  const { baselinePath, messages } = options;
  const parseBaseline = (source: string) => parseRatchetCounts(source, baselinePath);
  const writeBaseline = (counts: ReadonlyMap<string, number>) =>
    fs.writeFileSync(path.join(root, baselinePath), formatBaseline(counts, options.baselineHeader));
  try {
    const args = parseRatchetArgs(argv);
    if (args.staged && args.prune) {
      throw new Error("--prune cannot be combined with --staged");
    }

    const baseRef = resolveRatchetBase(root, args);
    const baseBaseline = baseRef
      ? loadRatchetReference(root, baseRef, baselinePath, parseBaseline)
      : null;
    const current = options.collectCurrent({ staged: args.staged });

    if (args.prune && baseBaseline === null && !fs.existsSync(path.join(root, baselinePath))) {
      writeBaseline(current);
      console.log(
        `Initialized ${baselinePath}: ${current.size} files, ${totalCount(current)} ${messages.countNoun}.`,
      );
      return 0;
    }
    const baseline = loadRatchetSnapshot(root, baselinePath, args.staged, parseBaseline);
    const renames =
      baseRef && baseBaseline
        ? listRatchetRenames(root, baseRef, args.staged, options.renameSourceRoots)
        : [];
    const allowedBaseline =
      baseRef && baseBaseline
        ? baselineWithVerifiedRenames(baseline, baseBaseline, renames)
        : baseBaseline;
    if (options.approvedTransfers && baseRef && baseBaseline && allowedBaseline) {
      const renamedPaths = new Map(renames.map(({ from, to }) => [from, to]));
      const removed = [...baseBaseline].reduce((sum, [file, count]) => {
        const currentPath = renamedPaths.get(file) ?? file;
        return count > (baseline.get(currentPath) ?? 0)
          ? sum + options.countAtRef(baseRef, file) - (current.get(currentPath) ?? 0)
          : sum;
      }, 0);
      for (const [filePath, count] of options.approvedTransfers ?? []) {
        const transferred = current.get(filePath) ?? 0;
        if (removed > transferred && totalCount(baseline) < totalCount(baseBaseline)) {
          allowedBaseline.set(filePath, Math.max(allowedBaseline.get(filePath) ?? 0, count));
        }
      }
    }
    const saved = compareRatchetCounts(current, baseline);
    if (reportsMainRatchets(args)) {
      const expanded = allowedBaseline ? collectRatchetDeltas(baseline, allowedBaseline, true) : [];
      reportRatchetWarnings(baselinePath, [
        { entries: formatDeltas(saved.increased, ">"), title: messages.increaseTitle },
        { entries: formatDeltas(expanded, ">"), title: messages.expansionTitle },
        { entries: formatDeltas(saved.decreased, "<"), title: "Unused baseline allowances" },
      ]);
    }

    const currentAllowance =
      baseRef && baseBaseline
        ? allowanceWithExistingBaseCounts(baseRef, current, baseline, options.countAtRef)
        : baseline;
    const expansionAllowance =
      baseRef && allowedBaseline
        ? allowanceWithExistingBaseCounts(baseRef, baseline, allowedBaseline, options.countAtRef)
        : allowedBaseline;
    const increases = collectRatchetDeltas(current, currentAllowance, true);
    const expanded = expansionAllowance
      ? collectRatchetDeltas(baseline, expansionAllowance, true)
      : [];
    const findings = [
      { entries: formatDeltas(increases, ">"), title: messages.increaseTitle },
      { entries: formatDeltas(expanded, ">"), title: messages.expansionTitle },
    ];
    if (reportRatchetFailures(findings, messages.guidance)) {
      return 1;
    }

    if (args.prune) {
      const pruned = new Map<string, number>();
      for (const [file, limit] of baseline) {
        const count = Math.min(limit, current.get(file) ?? 0);
        if (count > 0) {
          pruned.set(file, count);
        }
      }
      writeBaseline(pruned);
      console.log(
        `Pruned ${baselinePath}: ${baseline.size} -> ${pruned.size} files; ${totalCount(baseline)} -> ${totalCount(pruned)} ${messages.countNoun}.`,
      );
      return 0;
    }

    if (
      reportRatchetFailures([
        {
          entries: formatDeltas(saved.decreased, "<"),
          title: `Shrink ${baselinePath} entries (or run with --prune):`,
        },
      ])
    ) {
      return 1;
    }

    console.log(
      `${messages.successTitle}: ${current.size} files, ${totalCount(current)} grandfathered ${messages.countNoun}.`,
    );
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
