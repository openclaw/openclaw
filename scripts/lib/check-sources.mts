import { execFileSync } from "node:child_process";

const GIT_MAX_BUFFER = 256 * 1024 * 1024;

export function parseCheckArgs(argv: string[]) {
  const args: { base?: string; mergeBase: boolean; staged: boolean } = {
    mergeBase: true,
    staged: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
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

export function resolveCheckBase(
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
    throw new Error(`Could not resolve check base ref: ${resolved}`);
  }
  if (options.staged || options.mergeBase === false) {
    return resolved;
  }

  try {
    return execFileSync("git", ["merge-base", "HEAD", resolved], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    throw new Error(
      `Could not resolve check merge base for ${resolved}; provide reachable history or --base <prepared-ref> --no-merge-base.`,
    );
  }
}

export function loadCheckSources(root: string, filePaths: string[], ref = "") {
  if (filePaths.length === 0) {
    return new Map<string, string>();
  }
  const sources = new Map<string, string>();
  const output = execFileSync("git", ["cat-file", "--batch", "-z"], {
    cwd: root,
    input: filePaths.map((filePath) => ref + ":" + filePath).join("\0") + "\0",
    maxBuffer: GIT_MAX_BUFFER,
  });
  let offset = 0;
  for (const filePath of filePaths) {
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

export function reportCheckFailures(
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
