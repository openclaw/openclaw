import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import {
  loadRatchetReference,
  loadRatchetSnapshot,
  loadRatchetSources,
  parseRatchetArgs,
  parseRatchetScalar,
  resolveRatchetBase,
} from "./lib/shrink-ratchet.mts";

const BASELINE = "config/update-lines-baseline.txt";
const HEADER =
  "# Non-test TypeScript LF lines under src/update; this budget must match the current count.\n";

function countLines(root: string, ref: string | null) {
  const files = execFileSync(
    "git",
    ref
      ? ["ls-tree", "-r", "--name-only", "-z", ref, "--", "src/update"]
      : [
          "ls-files",
          "-z",
          ...(ref === null ? ["--cached", "--others", "--exclude-standard"] : []),
          "--",
          "src/update",
        ],
    { cwd: root, encoding: "utf8" },
  )
    .split("\0")
    .filter(
      (file) =>
        /\.(?:[cm]?ts|tsx)$/u.test(file) &&
        !/(?:\.test\.[^/]+$|\.test-support\.ts$|test-helpers|\/test-support\/)/u.test(file),
    );
  const paths = [...new Set(files)];
  const sources =
    ref === null
      ? paths
          .filter((file) => fs.existsSync(path.join(root, file)))
          .map((file) => fs.readFileSync(path.join(root, file), "utf8"))
      : loadRatchetSources(root, paths, ref).values();
  let count = 0;
  // Match the test-line ratchet and wc -l: count LF bytes, including blanks and comments.
  for (const source of sources) {
    for (
      let offset = source.indexOf("\n");
      offset !== -1;
      offset = source.indexOf("\n", offset + 1)
    ) {
      count += 1;
    }
  }
  return count;
}

function parseBaseline(source: string) {
  const count = parseRatchetScalar(source, BASELINE);
  if (!Number.isSafeInteger(count)) {
    throw new Error(`${BASELINE} must contain a safe integer`);
  }
  return count;
}

export function main(root = process.cwd(), argv = process.argv.slice(2)) {
  try {
    const args = parseRatchetArgs(argv);
    if (args.staged && args.prune) {
      throw new Error("--prune cannot be combined with --staged");
    }
    const base = resolveRatchetBase(root, args);
    if (!base) {
      throw new Error("The update-line ratchet needs a comparison base; pass --base <ref>.");
    }
    const previous = loadRatchetReference(root, base, BASELINE, parseBaseline);
    const baseline = loadRatchetSnapshot(root, BASELINE, args.staged, parseBaseline);
    const current = countLines(root, args.staged ? "" : null);
    // Only raising an existing budget opts in to exceeding the base tree's size.
    if (previous === null || baseline <= previous) {
      const before = countLines(root, base);
      if (baseline > before) {
        throw new Error(
          `${BASELINE} exceeds the comparison tree's count: ${baseline} > ${before}.`,
        );
      }
    }
    if (current > baseline) {
      throw new Error(
        `Update-line ratchet rejects growth: ${current} > ${baseline} LF lines in src/update. Remove ${current - baseline} lines or explicitly raise ${BASELINE} to ${current} for review.`,
      );
    }
    if (args.prune) {
      fs.writeFileSync(path.join(root, BASELINE), `${HEADER}${current}\n`);
    } else if (current < baseline) {
      throw new Error(`Shrink ${BASELINE} from ${baseline} to ${current} (or run with --prune).`);
    }
    console.log(`Update-line ratchet OK: ${current} non-test TypeScript LF lines in src/update.`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  process.exitCode = main();
}
