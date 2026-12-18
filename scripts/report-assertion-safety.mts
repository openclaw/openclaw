import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as ts from "typescript/ast";
import { loadCheckSources } from "./lib/check-sources.mts";
import {
  createNativeTypeScriptParser,
  type NativeTypeScriptParser,
} from "./lib/native-typescript.mts";
import {
  TYPE_ASSERTION_PRODUCTION_ROOTS,
  isSkippedTypeAssertionTestPath,
  pathMatchesTypeAssertionRoot,
} from "./lib/type-assertion-guard-scope.mjs";

const GIT_MAX_BUFFER = 256 * 1024 * 1024;
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts"]);
type AssertionNode = ts.AsExpression | ts.TypeAssertion;
type AssertionExemption = "const" | "unknown" | "safety-comment" | null;
type AssertionSite = {
  kind: "as" | "angle";
  start: number;
  end: number;
  line: number;
  column: number;
  exemption: AssertionExemption;
  fingerprint: string;
};
type AssertionFileReport = {
  path: string;
  blob: string;
  status: "unvisited" | "parsed" | "parse-error" | "excluded";
  exclusion: "declaration" | "test-support" | null;
  counted: number | null;
  sites: AssertionSite[];
  diagnostics: Array<{ line: number; column: number; message: string }>;
};
type AssertionSafetyReport = {
  version: 1;
  source: Record<"commit" | "tree" | "packageBlob" | "lockfileBlob", string | null>;
  tooling: { parserVersion: string | null; nodeVersion: string; sha256: Record<string, string> };
  complete: boolean;
  coverage: {
    discovered: number | null;
    parsed: number;
    failed: number;
    unvisited: number;
    excluded: number;
  };
  totals: {
    counted: number | null;
    exempt: number | null;
  };
  fingerprintKind: "sha256-assertion-text";
  matching: "not-performed";
  ambiguousFingerprints: Array<{ fingerprint: string; occurrences: number }>;
  files: AssertionFileReport[];
  errors: string[];
};

const compareStrings = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

function isDeclarationFile(filePath: string) {
  return [".d.ts", ".d.mts", ".d.cts"].some((suffix) => filePath.endsWith(suffix));
}

export function isGovernedAssertionSourcePath(filePath: string) {
  const normalized = filePath.replaceAll("\\", "/");
  return (
    TYPE_ASSERTION_PRODUCTION_ROOTS.some((root) =>
      pathMatchesTypeAssertionRoot(normalized, root),
    ) &&
    SOURCE_EXTENSIONS.has(path.posix.extname(normalized)) &&
    !isDeclarationFile(normalized) &&
    !isSkippedTypeAssertionTestPath(normalized)
  );
}

function collectSafetyCommentLines(sourceFile: ts.SourceFile, source: string) {
  const sameLine = new Set<number>();
  const standalone = new Set<number>();
  sourceFile.getLineStarts().forEach((lineStart, line) => {
    const lineEnd = source.indexOf("\n", lineStart);
    const text = source.slice(lineStart, lineEnd === -1 ? source.length : lineEnd);
    const commentStart = text.indexOf("//");
    if (commentStart === -1 || !/^\/\/\s*SAFETY:\s*\S/u.test(text.slice(commentStart).trim())) {
      return;
    }
    sameLine.add(line);
    if (text.slice(0, commentStart).trim() === "") {
      standalone.add(line);
    }
  });
  return { sameLine, standalone };
}

function assertionOperatorPosition(sourceFile: ts.SourceFile, node: AssertionNode) {
  if (ts.isTypeAssertion(node)) {
    return node.getStart(sourceFile);
  }
  const scanner = ts.createScanner(
    true,
    sourceFile.languageVariant,
    sourceFile.text,
    node.expression.end,
    node.type.pos - node.expression.end,
  );
  return scanner.scan() === ts.SyntaxKind.AsKeyword
    ? scanner.getTokenStart()
    : node.getStart(sourceFile);
}

export function countUnsafeAssertions(
  source: string,
  filePath: string,
  sourceFile: ts.SourceFile,
  parser: NativeTypeScriptParser,
) {
  const repoPath = filePath.replaceAll("\\", "/");
  if (isDeclarationFile(repoPath)) {
    return 0;
  }
  const diagnostic = parser.getSyntacticDiagnostics(sourceFile.fileName)[0];
  if (diagnostic) {
    const position = diagnostic.pos;
    const line = sourceFile.getLineAndCharacterOfPosition(position).line + 1;
    throw new Error(`${filePath}:${line}: ${diagnostic.text}`);
  }
  return scanAssertionNodes(source, sourceFile);
}

function scanAssertionNodes(
  source: string,
  sourceFile: ts.SourceFile,
  observe?: (node: AssertionNode, exemption: AssertionExemption) => void,
) {
  const safetyCommentLines = collectSafetyCommentLines(sourceFile, source);
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isAsExpression(node) || ts.isTypeAssertion(node)) {
      const isConstAssertion =
        ts.isTypeReferenceNode(node.type) &&
        ts.isIdentifier(node.type.typeName) &&
        node.type.typeName.text === "const" &&
        !node.type.typeArguments;
      let exemption: AssertionExemption = isConstAssertion ? "const" : null;
      if (!isConstAssertion && node.type.kind === ts.SyntaxKind.UnknownKeyword) {
        exemption = "unknown";
      } else if (!isConstAssertion) {
        const operatorLine = sourceFile.getLineAndCharacterOfPosition(
          assertionOperatorPosition(sourceFile, node),
        ).line;
        if (
          safetyCommentLines.sameLine.has(operatorLine) ||
          safetyCommentLines.standalone.has(operatorLine - 1)
        ) {
          exemption = "safety-comment";
        }
      }
      if (exemption === null) {
        count += 1;
      }
      observe?.(node, exemption);
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return count;
}

function sha256(source: string | Buffer) {
  return createHash("sha256").update(source).digest("hex");
}

export function collectAssertionSafetyReport(root: string, ref: string) {
  const report: AssertionSafetyReport = {
    version: 1,
    source: {
      commit: null,
      tree: null,
      packageBlob: null,
      lockfileBlob: null,
    },
    tooling: {
      parserVersion: null,
      nodeVersion: process.versions.node,
      sha256: {},
    },
    complete: false,
    coverage: { discovered: null, parsed: 0, failed: 0, unvisited: 0, excluded: 0 },
    totals: { counted: null, exempt: null },
    fingerprintKind: "sha256-assertion-text",
    matching: "not-performed",
    ambiguousFingerprints: [],
    files: [],
    errors: [],
  };
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER });
  try {
    for (const file of [
      "report-assertion-safety.mts",
      "lib/native-typescript.mts",
      "lib/check-sources.mts",
      "lib/type-assertion-guard-scope.mjs",
    ]) {
      report.tooling.sha256[`scripts/${file}`] = sha256(
        fs.readFileSync(new URL(file, import.meta.url)),
      );
    }
    const require = createRequire(import.meta.url);
    const manifest: unknown = JSON.parse(
      fs.readFileSync(require.resolve("typescript/package.json"), "utf8"),
    );
    if (
      typeof manifest !== "object" ||
      manifest === null ||
      !("version" in manifest) ||
      typeof manifest.version !== "string"
    ) {
      throw new Error("Installed TypeScript package has no version");
    }
    report.tooling.parserVersion = manifest.version;
    const commit = git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
    report.source.commit = commit;
    report.source.tree = git(["rev-parse", `${commit}^{tree}`]).trim();
    const entries = new Map<string, { mode: string; blob: string }>();
    for (const entry of git(["ls-tree", "-r", "-z", commit]).split("\0").filter(Boolean)) {
      const separator = entry.indexOf("\t");
      const [mode, , blob] = entry.slice(0, separator).split(" ");
      if (separator < 0 || !mode || !blob) {
        throw new Error("Invalid git ls-tree source inventory");
      }
      entries.set(entry.slice(separator + 1), { mode, blob });
    }
    report.source.packageBlob = entries.get("package.json")?.blob ?? null;
    report.source.lockfileBlob = entries.get("pnpm-lock.yaml")?.blob ?? null;
    report.files = [...entries.keys()]
      .filter(
        (file) =>
          TYPE_ASSERTION_PRODUCTION_ROOTS.some((sourceRoot) =>
            pathMatchesTypeAssertionRoot(file, sourceRoot),
          ) && SOURCE_EXTENSIONS.has(path.posix.extname(file)),
      )
      .toSorted(compareStrings)
      .map((file): AssertionFileReport => {
        const governed = isGovernedAssertionSourcePath(file);
        return {
          path: file,
          blob: entries.get(file)!.blob,
          status: governed ? "unvisited" : "excluded",
          exclusion: governed ? null : isDeclarationFile(file) ? "declaration" : "test-support",
          counted: governed ? null : 0,
          sites: [],
          diagnostics: [],
        };
      });
    report.coverage.discovered = report.files.length;
    const governed = report.files.filter((file) => file.status === "unvisited");
    using parser = createNativeTypeScriptParser({ cwd: root });
    for (let offset = 0; offset < governed.length; offset += 32) {
      const batch = governed.slice(offset, offset + 32);
      for (const file of batch) {
        const mode = entries.get(file.path)?.mode;
        if (mode !== "100644" && mode !== "100755") {
          throw new Error(`Cannot inventory non-regular source: ${file.path}`);
        }
      }
      const sources = loadCheckSources(
        root,
        batch.map((file) => file.path),
        commit,
      );
      const parsed = parser.parseSourceFiles(
        batch.map((file) => {
          const text = sources.get(file.path);
          if (text === undefined) {
            throw new Error(`Missing source: ${file.path}`);
          }
          return { fileName: file.path, text };
        }),
      );
      for (const [index, sourceFile] of parsed.entries()) {
        const file = batch[index]!;
        file.diagnostics = parser.getSyntacticDiagnostics(sourceFile.fileName).map((diagnostic) => {
          const position = sourceFile.getLineAndCharacterOfPosition(diagnostic.pos);
          return {
            line: position.line + 1,
            column: position.character + 1,
            message: diagnostic.text,
          };
        });
        file.diagnostics.sort(
          (left, right) =>
            left.line - right.line ||
            left.column - right.column ||
            compareStrings(left.message, right.message),
        );
        if (file.diagnostics.length > 0) {
          file.status = "parse-error";
          continue;
        }
        file.counted = scanAssertionNodes(sourceFile.text, sourceFile, (node, exemption) => {
          const start = node.getStart(sourceFile);
          const position = sourceFile.getLineAndCharacterOfPosition(
            assertionOperatorPosition(sourceFile, node),
          );
          file.sites.push({
            kind: ts.isAsExpression(node) ? "as" : "angle",
            start,
            end: node.end,
            line: position.line + 1,
            column: position.character + 1,
            exemption,
            fingerprint: sha256(sourceFile.text.slice(start, node.end)),
          });
        });
        file.sites.sort((left, right) => left.start - right.start || left.end - right.end);
        file.status = "parsed";
      }
    }
  } catch (error) {
    report.errors.push(error instanceof Error ? error.message : String(error));
  }
  const fingerprints = new Map<string, number>();
  let counted = 0;
  let exempt = 0;
  for (const file of report.files) {
    report.coverage[file.status === "parse-error" ? "failed" : file.status] += 1;
    counted += file.counted ?? 0;
    for (const site of file.sites) {
      exempt += site.exemption === null ? 0 : 1;
      fingerprints.set(site.fingerprint, (fingerprints.get(site.fingerprint) ?? 0) + 1);
    }
  }
  report.ambiguousFingerprints = [...fingerprints]
    .filter(([, count]) => count > 1)
    .toSorted(([left], [right]) => compareStrings(left, right))
    .map(([fingerprint, occurrences]) => ({ fingerprint, occurrences }));
  report.complete =
    report.errors.length === 0 && report.coverage.failed === 0 && report.coverage.unvisited === 0;
  if (report.complete) {
    report.totals.counted = counted;
    report.totals.exempt = exempt;
  }
  return report;
}

export function main(root = process.cwd(), argv: string[] = process.argv.slice(2)) {
  if (argv.length !== 1 || !argv[0] || argv[0].startsWith("-")) {
    console.error("Usage: report:assertion-safety <commit-or-ref>");
    return 1;
  }
  const report = collectAssertionSafetyReport(root, argv[0]);
  console.log(JSON.stringify(report, null, 2));
  return report.complete ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
