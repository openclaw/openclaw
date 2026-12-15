import fs from "node:fs";
import path from "node:path";
import * as ts from "typescript/ast";
import { afterAll, describe, expect, it } from "vitest";
import { createNativeTypeScriptParser } from "../../scripts/lib/native-typescript.mts";
import { expectNoReaddirSyncDuring } from "../test-utils/fs-scan-assertions.js";
import { listGitTrackedFiles, toRepoRelativePath } from "../test-utils/repo-files.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const SCAN_ROOTS = ["src", "packages", "extensions"] as const;

const ALLOWED_PREFIXES = ["src/", "packages/memory-host-sdk/"] as const;

function isSourceFile(filePath: string): boolean {
  return filePath.endsWith(".ts") && !filePath.endsWith(".test.ts") && !filePath.endsWith(".d.ts");
}

function listSourceFiles(): string[] {
  const files = listGitTrackedFiles({ repoRoot: REPO_ROOT, pathspecs: SCAN_ROOTS });
  if (!files) {
    throw new Error("Import boundary audit requires a Git source checkout");
  }
  return files.filter(isSourceFile).map((file) => path.join(REPO_ROOT, file));
}

function allow(surface: string, values: readonly string[], types?: readonly string[]) {
  return { [`@openclaw/fs-safe/${surface}`]: { values, types } };
}

const PLUGIN_OWNED_FS_SAFE_IMPORTS: Record<
  string,
  Record<string, { values: readonly string[]; types?: readonly string[] }>
> = {
  "extensions/acpx/src/codex-auth-bridge.ts": allow("json", ["tryReadJson"]),
  "extensions/codex/src/app-server/computer-use-service-path.ts": allow(
    "advanced",
    ["assertDirectoryIdentitySync", "readDirectoryIdentity"],
    ["DirectoryIdentity"],
  ),
  "extensions/codex/src/app-server/remote-workspace-path.ts": allow("path", [
    "normalizeWindowsPathForComparison",
  ]),
  "extensions/codex/src/migration/helpers.ts": allow("json", ["tryReadJson"]),
  "extensions/cua-computer/src/driver-artifact-verification.ts": allow("durability", [
    "sha256FileSync",
  ]),
  "extensions/feishu/src/doctor.ts": allow("path", ["safeStatSync"]),
  "extensions/knowledge/src/attachment-file.ts": allow("advanced", ["readFileWindowFullySync"]),
  "extensions/knowledge/src/directory-sync.ts": allow("durability", ["syncDirectorySync"]),
  "extensions/knowledge/src/files.ts": allow("root", ["root"], ["Root", "RootReadOptions"]),
  "extensions/knowledge/src/ontology.ts": allow("errors", ["FsSafeError"]),
  "extensions/knowledge/src/publication-files.ts": allow("advanced", ["retainEntryForPublication"]),
  "extensions/knowledge/src/vault-scan.ts": allow("advanced", [
    "openRootFileSync",
    "readFileDescriptorBoundedSync",
    "readFileWindowFullySync",
  ]),
  "extensions/llama-cpp/src/llama-server-install.ts": allow("durability", ["sha256File"]),
  "extensions/qa-lab/src/lab-server-ui.ts": allow("walk", ["walkDirectorySync"]),
  "extensions/qa-lab/src/mantis/run-cleanup.runtime.ts": allow("advanced", [
    "sameFileIdentity",
    "withTimeout",
  ]),
  "extensions/qa-lab/src/scenario-catalog.ts": allow("walk", ["walkDirectorySync"]),
  "extensions/migrate-claude/skills.ts": allow("walk", ["walkDirectory"]),
  "extensions/signal/src/install-signal-cli.ts": allow("walk", ["walkDirectory"]),
  "extensions/openshell/src/backend.ts": {
    ...allow("atomic", ["movePathWithCopyFallback"], ["MovePathPublicationReceipt"]),
    ...allow("guest", ["GUEST_FILESYSTEM_PYTHON"]),
  },
  "extensions/openshell/src/mirror.ts": allow("durability", [
    "isHardlinkFallbackError",
    "publishFileExclusive",
  ]),
  "extensions/matrix/src/matrix/state-layout-walk.ts": {
    ...allow("path", ["hasNodeErrorCode"]),
    ...allow("walk", ["walkDirectory"]),
  },
  "extensions/matrix/src/matrix/monitor/startup-verification.ts": allow("json", ["tryReadJson"]),
  "extensions/matrix/src/matrix/sdk/crypto-store-ownership.ts": allow("durability", [
    "syncDirectory",
  ]),
  "extensions/matrix/src/matrix/thread-bindings.ts": allow("json", ["tryReadJson"]),
  "extensions/memory-core/src/migration/doctor-memory-sidecar.ts": allow("walk", ["walkDirectory"]),
  "extensions/oc-path/src/cli.ts": allow("advanced", ["overwriteFileHandle"]),
  "extensions/file-transfer/src/node-host/file-write.ts": allow("advanced", [
    "overwriteFileHandle",
  ]),
  "extensions/file-transfer/src/tools/dir-fetch-tool.ts": {
    ...allow("durability", ["sha256File"]),
    ...allow("walk", ["walkDirectory"]),
  },
};

function sourceWithoutPluginOwnedImports(filePath: string, source: string): string {
  const modules = PLUGIN_OWNED_FS_SAFE_IMPORTS[filePath];
  if (!modules) {
    return source;
  }
  const parsed = parser.parseSourceFile(filePath, source);
  let checkedSource = source;
  for (const statement of parsed.statements.toReversed()) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const allowed = modules[statement.moduleSpecifier.text];
    if (!allowed) {
      continue;
    }
    const clause = statement.importClause;
    const bindings = clause?.namedBindings;
    if (
      !clause ||
      clause.name ||
      !bindings ||
      !ts.isNamedImports(bindings) ||
      bindings.elements.length === 0 ||
      !bindings.elements.every((element) => {
        const name = (element.propertyName ?? element.name).text;
        return (
          allowed.values.includes(name) ||
          (allowed.types?.includes(name) &&
            (clause.phaseModifier === ts.SyntaxKind.TypeKeyword || element.isTypeOnly))
        );
      })
    ) {
      continue;
    }
    const specifier = statement.moduleSpecifier;
    checkedSource =
      checkedSource.slice(0, specifier.getStart(parsed)) + checkedSource.slice(specifier.end);
  }
  return checkedSource;
}

function hasDisallowedFsSafeImport(filePath: string, source: string): boolean {
  if (ALLOWED_PREFIXES.some((prefix) => filePath.startsWith(prefix))) {
    return false;
  }
  const checked = sourceWithoutPluginOwnedImports(filePath, source);
  return checked.includes('"@openclaw/fs-safe') || checked.includes("'@openclaw/fs-safe");
}

const parser = createNativeTypeScriptParser();
afterAll(() => parser.close());

const importFsSafe = (bindings: string, surface = "atomic") =>
  `import { ${bindings} } from "@openclaw/fs-safe/${surface}";`;
const rootImport = importFsSafe("root", "root");
const moveImport = importFsSafe("movePathWithCopyFallback");

describe("fs-safe import boundary", () => {
  it.each([
    [
      "extensions/file-transfer/src/tools/dir-fetch-tool.ts",
      [
        importFsSafe("sha256File as hash", "durability"),
        importFsSafe("walkDirectory as walk", "walk"),
      ].join("\n"),
      importFsSafe("sha256File, publishFileExclusive", "durability"),
    ],
    [
      "extensions/file-transfer/src/node-host/file-write.ts",
      importFsSafe("overwriteFileHandle as operation", "advanced"),
      importFsSafe("overwriteFileHandle, root", "advanced"),
    ],
    [
      "extensions/codex/src/app-server/remote-workspace-path.ts",
      importFsSafe("normalizeWindowsPathForComparison as normalize", "path"),
      importFsSafe("normalizeWindowsPathForComparison, safeStatSync", "path"),
    ],
  ])("limits %s helpers", (owner, source, extra) => {
    expect(hasDisallowedFsSafeImport(owner, source)).toBe(false);
    expect(hasDisallowedFsSafeImport(`${owner}.other.ts`, source)).toBe(true);
    expect(hasDisallowedFsSafeImport(owner, extra)).toBe(true);
    expect(hasDisallowedFsSafeImport(owner, `${source}\n${rootImport}`)).toBe(true);
  });

  it.each([
    [
      "move and receipt",
      importFsSafe("movePathWithCopyFallback, type MovePathPublicationReceipt"),
      false,
    ],
    ["move alias", importFsSafe("movePathWithCopyFallback as move"), false],
    [
      "receipt alias",
      'import type { MovePathPublicationReceipt as Receipt } from "@openclaw/fs-safe/atomic";',
      false,
    ],
    ["receipt value", importFsSafe("MovePathPublicationReceipt"), true],
    ["other atomic helper", importFsSafe("replaceFileAtomic"), true],
    ["misleading alias", importFsSafe("replaceFileAtomic as movePathWithCopyFallback"), true],
    ["mixed imports", importFsSafe("movePathWithCopyFallback, replaceFileAtomic"), true],
    ["namespace", 'import * as atomic from "@openclaw/fs-safe/atomic";', true],
    ["default", 'import atomic from "@openclaw/fs-safe/atomic";', true],
    ["side effect", 'import "@openclaw/fs-safe/atomic";', true],
    ["empty import", 'import {} from "@openclaw/fs-safe/atomic";', true],
    ["re-export", 'export { movePathWithCopyFallback } from "@openclaw/fs-safe/atomic";', true],
    ["quoted dynamic import", 'const atomic = await import("@openclaw/fs-safe/atomic");', true],
    ["require", 'const atomic = require("@openclaw/fs-safe/atomic");', true],
    ["other subpath", rootImport, true],
  ] as const)("limits the OpenShell exception: %s", (_label, source, expected) => {
    expect(hasDisallowedFsSafeImport("extensions/openshell/src/backend.ts", source)).toBe(expected);
  });

  it.each([
    ["extensions/openshell/src/elsewhere.ts", true],
    ["extensions/example/src/backend.ts", true],
    ["src/agents/workspace-bootstrap-publish.ts", false],
  ] as const)("preserves the file boundary for %s", (filePath, expected) => {
    expect(hasDisallowedFsSafeImport(filePath, moveImport)).toBe(expected);
  });

  it("still rejects another direct import beside the allowed move", () => {
    expect(
      hasDisallowedFsSafeImport(
        "extensions/openshell/src/backend.ts",
        `${moveImport}\n${rootImport}`,
      ),
    ).toBe(true);
  });

  it("keeps plugin filesystem imports within their reviewed dependency surface", () => {
    const files = expectNoReaddirSyncDuring(listSourceFiles);
    expect(files.length).toBeGreaterThan(0);
    expect(files.every(isSourceFile)).toBe(true);
    const violations = files
      .map((filePath) => toRepoRelativePath(REPO_ROOT, filePath))
      .filter((filePath) =>
        hasDisallowedFsSafeImport(
          filePath,
          fs.readFileSync(path.join(REPO_ROOT, filePath), "utf8"),
        ),
      );

    expect(violations).toStrictEqual([]);
  });
});
