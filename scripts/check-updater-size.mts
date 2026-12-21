import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getChangedPathFacts, isTestOnlyPath } from "./lib/changed-path-facts.mjs";
import {
  loadRatchetReference,
  loadRatchetSnapshot,
  loadRatchetSources,
  parseRatchetArgs,
  reportRatchetWarnings,
  reportsMainRatchets,
  parseRatchetScalar,
  resolveRatchetBase,
} from "./lib/shrink-ratchet.mts";

const BUDGET_PATH = "config/updater-size-budget.txt";
const UPDATER_ROOT = "src/update";
const HARD_MAXIMUM = 6000;
const PRODUCTION_ROOTS = ["src", "packages", "extensions", "ui"];
const BUDGET_STEP = 100;

function isProductionPath(file: string) {
  const facts = getChangedPathFacts(file);
  return (
    facts.surface !== "docs" &&
    !facts.isTestOnly &&
    !facts.isChangedLaneTest &&
    !isTestOnlyPath(file) &&
    !/(?:^|\/)(?:__fixtures__|fixtures)\//u.test(file)
  );
}

const isUpdaterPath = (file: string) =>
  file.startsWith(UPDATER_ROOT + "/") && isProductionPath(file);
const isProductionSourcePath = (file: string) =>
  PRODUCTION_ROOTS.some((root) => file.startsWith(root + "/")) &&
  /\.[cm]?[jt]sx?$/u.test(file) &&
  isProductionPath(file);

function countLines(source: string) {
  return source === "" ? 0 : source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
}

function isRegularFile(root: string, file: string) {
  try {
    return fs.lstatSync(path.join(root, file)).isFile();
  } catch {
    return false;
  }
}

function git(root: string, args: string[]) {
  return execFileSync("git", args, { cwd: root, maxBuffer: 256 * 1024 * 1024 }).toString("utf8");
}

function countSnapshot(root: string, files: string[], ref: string | null) {
  const counted = files.filter(isUpdaterPath);
  const sources =
    ref === null
      ? new Map(counted.map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]))
      : loadRatchetSources(root, counted, ref);
  return new Map([...sources].map(([file, source]) => [file, countLines(source)]));
}

function listChanges(root: string, base: string, staged: boolean, renames: boolean) {
  const fields = git(root, [
    "diff",
    "--numstat",
    "-z",
    renames ? "--find-renames" : "--no-renames",
    ...(staged ? ["--cached"] : []),
    base,
    "--",
    ...PRODUCTION_ROOTS,
  ]).split("\0");
  const changes: { file: string; from?: string; added: number; removed: number }[] = [];
  for (let index = 0; index < fields.length - 1;) {
    const [added = "", removed = "", file = ""] = fields[index++]!.split("\t");
    const from = file ? undefined : fields[index++];
    changes.push({
      file: file || fields[index++]!,
      ...(from ? { from } : {}),
      added: Number(added) || 0,
      removed: Number(removed) || 0,
    });
  }
  if (!staged) {
    for (const file of git(root, [
      "ls-files",
      "-z",
      "--others",
      "--exclude-standard",
      "--",
      ...PRODUCTION_ROOTS,
    ])
      .split("\0")
      .filter(
        (entry) =>
          (isUpdaterPath(entry) || isProductionSourcePath(entry)) && isRegularFile(root, entry),
      )) {
      changes.push({
        file,
        added: countLines(fs.readFileSync(path.join(root, file), "utf8")),
        removed: 0,
      });
    }
  }
  return changes;
}

export function main(argv: string[] = process.argv.slice(2), root = process.cwd()) {
  const args = parseRatchetArgs(argv);
  if (args.prune) {
    throw new Error(
      "The updater size budget must be lowered explicitly; --prune is not supported.",
    );
  }
  const { staged } = args;
  const parseBudget = (source: string) => parseRatchetScalar(source, BUDGET_PATH);
  const budget = loadRatchetSnapshot(root, BUDGET_PATH, staged, parseBudget);
  const baseRef = resolveRatchetBase(root, {
    ...args,
    base: args.base ?? "origin/main",
    staged: false,
  });
  if (!baseRef) {
    throw new Error("Could not resolve updater size budget base");
  }
  if (budget > HARD_MAXIMUM) {
    throw new Error(`${BUDGET_PATH} budget ${budget} exceeds the hard maximum ${HARD_MAXIMUM}`);
  }
  const baseBudget = loadRatchetReference(root, baseRef, BUDGET_PATH, parseBudget);
  if (baseBudget !== null && budget > baseBudget) {
    throw new Error(
      `${BUDGET_PATH} rose from ${baseBudget} to ${budget}; the updater size budget may only be lowered`,
    );
  }

  const currentFiles = git(root, [
    "ls-files",
    "-z",
    "--cached",
    ...(staged ? [] : ["--others", "--exclude-standard"]),
    "--",
    UPDATER_ROOT,
  ])
    .split("\0")
    .filter((file) => file && (staged || isRegularFile(root, file)));
  const current = countSnapshot(root, currentFiles, staged ? "" : null);
  const base = countSnapshot(
    root,
    git(root, ["ls-tree", "-r", "-z", "--name-only", baseRef, "--", UPDATER_ROOT]).split("\0"),
    baseRef,
  );
  const sum = (counts: Map<string, number>) => [...counts.values()].reduce((a, b) => a + b, 0);
  const count = sum(current);
  const updaterDelta = count - sum(base);
  const changes = listChanges(root, baseRef, staged, true);
  const outsideDelta = listChanges(root, baseRef, staged, false)
    .filter(({ file }) => isProductionSourcePath(file) && !isUpdaterPath(file))
    .reduce((total, { added, removed }) => total + added - removed, 0);
  const overallDelta = updaterDelta + outsideDelta;
  const signed = (value: number) => (value < 0 ? String(value) : `+${value}`);

  console.log(
    `updater production size ${count}/${budget} (${budget - count} headroom; ${signed(updaterDelta)} vs base)`,
  );
  for (const { file, from, added, removed } of changes) {
    if (isUpdaterPath(file) || (from && isUpdaterPath(from))) {
      console.log(`  ${from ? `${from} -> ` : ""}${file} +${added} -${removed}`);
    }
  }
  console.log(`overall production source delta ${signed(overallDelta)}`);
  if (updaterDelta < 0 && outsideDelta > 0) {
    console.log(
      `${UPDATER_ROOT} changed by ${updaterDelta} while other production source changed by ${signed(outsideDelta)}; confirm updater logic did not move to an uncounted module`,
    );
  }
  const recommended = Math.ceil((count + BUDGET_STEP) / BUDGET_STEP) * BUDGET_STEP;
  if (recommended < budget) {
    console.log(
      `recommended budget ${recommended}: lower ${BUDGET_PATH} in a follow-up once this reduction holds on main`,
    );
  }
  if (count > budget) {
    const message = `updater production size ${count} exceeds budget ${budget} by ${count - budget}; remove production lines from ${UPDATER_ROOT} instead of raising the budget or moving logic elsewhere`;
    if (!reportsMainRatchets(args)) {
      throw new Error(message);
    }
    reportRatchetWarnings(BUDGET_PATH, [{ title: "Updater size budget", entries: [message] }]);
  }
  return count;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
