import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { scanClosedMockFactories } from "./lib/mock-factory-scan.mts";
import { createNativeTypeScriptParser } from "./lib/native-typescript.mts";
import {
  compareRatchetSets,
  loadRatchetReference,
  loadRatchetSnapshot,
  loadRatchetSources,
  parseRatchetArgs,
  reportRatchetWarnings,
  reportsMainRatchets,
  reportRatchetFailures,
  resolveRatchetBase,
} from "./lib/shrink-ratchet.mts";
import { getImportGraphAliases, resolveImportSpecifiers } from "./test-projects.test-support.mts";

const BASELINE = "config/test-mock-exports-baseline.txt";
const MAX_BUFFER = 256 * 1024 * 1024;
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const MOCK_CALL_CANDIDATE_RE =
  /\.(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(?:mock|doMock)(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(?:\?\.\s*)*[(<]|\\u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4})/u;
const HEADER = [
  "# Exact first-party vi.mock/vi.doMock factories without real-module pass-through.",
  "# New factories require importOriginal/vi.importActual pass-through or an adjacent",
  "# // mock-isolation: reason annotation. Existing entries may only shrink.",
  "# JSON tuple: source path, specifier, factory/target SHA-256, duplicate ordinal.",
  "",
].join("\n");

function parseBaseline(source: string) {
  const entries = new Set<string>();
  for (const line of source.split(/\r?\n/u)) {
    if (!line || line.startsWith("#")) {
      continue;
    }
    const value: unknown = JSON.parse(line);
    if (
      !Array.isArray(value) ||
      value.length !== 4 ||
      typeof value[0] !== "string" ||
      typeof value[1] !== "string" ||
      typeof value[2] !== "string" ||
      !/^[0-9a-f]{64}$/u.test(value[2]) ||
      typeof value[3] !== "number" ||
      !Number.isSafeInteger(value[3]) ||
      value[3] < 1 ||
      entries.has(line) ||
      JSON.stringify(value) !== line
    ) {
      throw new Error(`Invalid ${BASELINE} entry`);
    }
    entries.add(line);
  }
  return entries;
}

export function createMockSourceView(root: string, staged: boolean, ref?: string) {
  const files = execFileSync(
    "git",
    ref
      ? ["ls-tree", "-r", "--name-only", "-z", ref]
      : ["ls-files", "-z", ...(staged ? [] : ["--cached", "--others", "--exclude-standard"])],
    { cwd: root, maxBuffer: MAX_BUFFER },
  )
    .toString("utf8")
    .split("\0")
    .filter(Boolean);
  const inventory = new Set(files);
  const readSources = (names: string[]) =>
    staged || ref
      ? loadRatchetSources(root, names, ref ?? "")
      : new Map(
          names.flatMap((file): [string, string][] => {
            const full = path.join(root, file);
            return fs.existsSync(full) ? [[file, fs.readFileSync(full, "utf8")]] : [];
          }),
        );
  const manifests = readSources(
    files.filter(
      (file) =>
        file === "tsconfig.json" ||
        /^(?:(?:packages|extensions)\/[^/]+\/)?package\.json$/u.test(file),
    ),
  );
  const aliases = getImportGraphAliases(root, manifests);
  const aliasResolutions = new Map<string, string[]>();
  return {
    readSources,
    resolve: (file: string, specifier: string) =>
      resolveImportSpecifiers(
        file,
        specifier,
        inventory,
        EXTENSIONS,
        aliases,
        aliasResolutions,
        true,
      ),
  };
}

const MANIFEST_RE = /^(?:tsconfig\.json|(?:(?:packages|extensions)\/[^/]+\/)?package\.json)$/u;
const SCANNER_OWNERS = new Set([
  BASELINE,
  "scripts/check-test-mock-exports.mts",
  "scripts/lib/mock-factory-scan.mts",
  "scripts/lib/shrink-ratchet.mts",
  "scripts/test-projects.test-support.mts",
]);
const isCodeFile = (file: string) =>
  EXTENSIONS.includes(path.extname(file)) && !/\.d\.[cm]?ts$/u.test(file);

function modifiedCodeFilesOnly(root: string, base: string, staged: boolean): string[] | null {
  const diff = spawnSync(
    "git",
    ["diff", "--name-status", "-z", "--no-renames", ...(staged ? ["--cached"] : []), base],
    { cwd: root, encoding: "utf8", maxBuffer: MAX_BUFFER },
  );
  if (diff.error || diff.status !== 0) {
    return null;
  }
  const tokens = diff.stdout.split("\0");
  const modified: string[] = [];
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const status = tokens[index]!;
    const file = tokens[index + 1]!;
    if (!status || !file) {
      continue;
    }
    if (MANIFEST_RE.test(file) || SCANNER_OWNERS.has(file)) {
      return null;
    }
    if (!isCodeFile(file)) {
      continue;
    }
    if (status !== "M") {
      return null;
    }
    modified.push(file);
  }
  if (!staged) {
    const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: MAX_BUFFER,
    });
    if (untracked.error || untracked.status !== 0) {
      return null;
    }
    for (const file of untracked.stdout.split("\0").filter(Boolean)) {
      if (MANIFEST_RE.test(file) || SCANNER_OWNERS.has(file) || isCodeFile(file)) {
        return null;
      }
    }
  }
  return modified;
}

function scanCodeFiles(
  root: string,
  view: ReturnType<typeof createMockSourceView>,
  codeFiles: string[],
) {
  const candidates = [...view.readSources(codeFiles)].filter(([, text]) =>
    MOCK_CALL_CANDIDATE_RE.test(text),
  );
  const entries = new Set<string>();
  const locations = new Map<string, string>();
  if (candidates.length === 0) {
    return { entries, locations };
  }
  using parser = createNativeTypeScriptParser({ cwd: root });
  const batchSize = 256;
  for (let offset = 0; offset < candidates.length; offset += batchSize) {
    const batch = candidates.slice(offset, offset + batchSize);
    const syntax = parser.parseSourceFiles(batch.map(([fileName, text]) => ({ fileName, text })));
    const diagnostics = parser.getSyntacticDiagnostics();
    if (diagnostics.length > 0) {
      throw new Error(`Mock factory scan requires valid syntax: ${diagnostics[0]!.text}`);
    }
    syntax.forEach((source, index) => {
      const file = batch[index]![0];
      const resolve = (specifier: string) => view.resolve(file, specifier);
      const occurrences = new Map<string, number>();
      for (const finding of scanClosedMockFactories(source, resolve)) {
        const fingerprint = createHash("sha256")
          .update(JSON.stringify([resolve(finding.specifier).toSorted(), finding.fingerprint]))
          .digest("hex");
        const identity = JSON.stringify([file, finding.specifier, fingerprint]);
        const ordinal = (occurrences.get(identity) ?? 0) + 1;
        occurrences.set(identity, ordinal);
        const entry = JSON.stringify([file, finding.specifier, fingerprint, ordinal]);
        entries.add(entry);
        locations.set(entry, `${file}:${finding.line}: ${finding.specifier}`);
      }
    });
  }
  return { entries, locations };
}

function currentFactories(
  root: string,
  staged: boolean,
  ref?: string,
  incremental?: { base: string; reference: Set<string> },
) {
  const view = createMockSourceView(root, staged, ref);
  if (!ref && incremental) {
    const modified = modifiedCodeFilesOnly(root, incremental.base, staged);
    if (modified !== null) {
      const scanned = scanCodeFiles(root, view, modified);
      const modifiedSet = new Set(modified);
      const entries = new Set<string>(scanned.entries);
      for (const entry of incremental.reference) {
        const file = (JSON.parse(entry) as [string, string, string, number])[0];
        if (!modifiedSet.has(file)) {
          entries.add(entry);
        }
      }
      return { entries, locations: scanned.locations };
    }
  }
  const grep = spawnSync(
    "git",
    [
      "grep",
      "-l",
      "-z",
      "-F",
      "-w",
      ...(ref ? [] : staged ? ["--cached"] : ["--untracked"]),
      "-e",
      "mock",
      "-e",
      "doMock",
      ...(ref ? [ref] : []),
      "--",
      ".",
    ],
    { cwd: root, encoding: "utf8", maxBuffer: MAX_BUFFER },
  );
  if (grep.error || (grep.status !== 0 && grep.status !== 1)) {
    throw grep.error ?? new Error(grep.stderr || "Could not inventory mock factories");
  }
  const codeFiles = grep.stdout
    .split("\0")
    .filter(Boolean)
    .map((file) => (ref ? file.slice(ref.length + 1) : file))
    .filter(isCodeFile);
  return scanCodeFiles(root, view, codeFiles);
}

function check(root: string, input: { argv: string[] } | { frozenSha: string }) {
  try {
    const frozenSha = "frozenSha" in input ? input.frozenSha : undefined;
    const args = "argv" in input ? parseRatchetArgs(input.argv) : { prune: false, staged: false };
    if (args.staged && args.prune) {
      throw new Error("--prune cannot be combined with --staged");
    }
    const base = frozenSha ?? resolveRatchetBase(root, args);
    if (!base) {
      throw new Error("Mock factory ratchet requires a Git base commit");
    }
    const reference = loadRatchetReference(root, base, BASELINE, parseBaseline);
    if (frozenSha && reference === null) {
      throw new Error(`Missing ${BASELINE} in frozen candidate ${frozenSha}`);
    }
    const allowed = reference ?? currentFactories(root, false, base).entries;
    const current = currentFactories(
      root,
      args.staged,
      frozenSha,
      reference !== null && !frozenSha ? { base, reference } : undefined,
    );
    const write = (entries: Set<string>) =>
      fs.writeFileSync(
        path.join(root, BASELINE),
        HEADER + [...entries].toSorted().join("\n") + "\n",
      );
    if (args.prune && reference === null) {
      const additions = compareRatchetSets(current.entries, allowed).added;
      if (
        reportRatchetFailures([
          {
            title: "New mock factories cannot enter the initial baseline:",
            entries: additions.map((entry) => current.locations.get(entry)!),
          },
        ])
      ) {
        return 1;
      }
      write(current.entries);
      console.log(`Initialized ${BASELINE}: ${current.entries.size} exact factories.`);
      return 0;
    }
    const baseline = frozenSha
      ? allowed
      : loadRatchetSnapshot(root, BASELINE, args.staged, parseBaseline);
    const delta = compareRatchetSets(current.entries, baseline);
    const expanded = compareRatchetSets(baseline, allowed).added;
    const findings = [
      {
        title: "First-party mock factories must preserve real exports or explain isolation:",
        entries: delta.added.map((entry) => current.locations.get(entry)!),
      },
      { title: "The mock factory baseline may only shrink:", entries: expanded },
    ];
    if (!frozenSha && reportsMainRatchets(args)) {
      reportRatchetWarnings(BASELINE, [
        ...findings,
        { title: "Unused mock allowances", entries: delta.removed },
      ]);
    }
    if (
      reportRatchetFailures(
        findings,
        "Spread the real module via importOriginal/vi.importActual, or place // mock-isolation: reason immediately above the mock call when real state must stay isolated.",
      )
    ) {
      return 1;
    }
    if (args.prune) {
      write(current.entries);
      console.log(
        `Pruned ${BASELINE}: ${baseline.size} -> ${current.entries.size} exact factories.`,
      );
      return 0;
    }
    if (
      reportRatchetFailures([
        { title: `Shrink ${BASELINE} (run with --prune):`, entries: delta.removed },
      ])
    ) {
      return 1;
    }
    console.log(`Mock factory ratchet OK: ${current.entries.size} grandfathered factories.`);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

export function main(root = process.cwd(), argv = process.argv.slice(2)) {
  return check(root, { argv });
}

export function checkFrozenMockExports(root: string, frozenSha: string) {
  return check(root, { frozenSha });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main();
}
